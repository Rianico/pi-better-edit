import { splitLines } from "../utils.js";

/**
 * SAFETY: AnchorLineMap — in-memory anchor line hint for the resolved edit range (#377).
 * Shape: sessionKey -> path -> anchor -> { line, snapshot }, plus the latest served content
 * string per (session, path) for duplicate-span hints. No SQL, no I/O, no async.
 * ONLY a content-bearing serve (read, auto-read, write) feeds it; text-less diff/reject
 * serves are excluded: the read guard's coverage rule needs the served bytes.
 * A stale entry is a hint only: the engine verifies bytes and the read guard re-checks the
 * range. A miss, a retired anchor, or mixed snapshots yields null, never a guess.
 */
export type AnchorLine = { line: number; snapshot: string };

export interface ForeignServedSpanMatch {
  path: string;
  anchorFrom: string;
  anchorTo: string;
  lineCount: number;
}

const sessions = new Map<string, Map<string, Map<string, AnchorLine>>>();
type ServedContentState = { snapshot: string; content?: string };
const servedContents = new Map<string, Map<string, ServedContentState>>();

/** Record the served line for one anchor. The newest serve of the anchor wins. */
export function recordAnchorLine(
  sessionKey: string,
  path: string,
  anchor: string,
  line: number,
  snapshot: string,
  content?: string,
): void {
  let files = sessions.get(sessionKey);
  if (files === undefined) {
    files = new Map();
    sessions.set(sessionKey, files);
  }
  let anchors = files.get(path);
  if (anchors === undefined) {
    anchors = new Map();
    files.set(path, anchors);
  }
  anchors.set(anchor, { line, snapshot });
  let byPath = servedContents.get(sessionKey);
  if (byPath === undefined) {
    byPath = new Map();
    servedContents.set(sessionKey, byPath);
  }
  let current = byPath.get(path);
  if (current === undefined) {
    current = { snapshot };
    byPath.set(path, current);
  } else if (current.snapshot !== snapshot) {
    current.snapshot = snapshot;
    delete current.content;
  }
  if (content !== undefined) current.content = content;
}

/** The served line for one anchor, or undefined when this session never served it. */
export function lookupAnchorLine(
  sessionKey: string,
  path: string,
  anchor: string,
): AnchorLine | undefined {
  return sessions.get(sessionKey)?.get(path)?.get(anchor);
}

/** Retire one anchor after the session's lease for it was retired. */
export function retireAnchorLine(sessionKey: string, path: string, anchor: string): void {
  const files = sessions.get(sessionKey);
  const anchors = files?.get(path);
  if (files === undefined || anchors === undefined) return;
  anchors.delete(anchor);
  if (anchors.size === 0) {
    files.delete(path);
    if (files.size === 0) sessions.delete(sessionKey);
    const byPath = servedContents.get(sessionKey);
    if (byPath !== undefined) {
      byPath.delete(path);
      if (byPath.size === 0) servedContents.delete(sessionKey);
    }
  }
}

/** Forget every anchor for one (session, path) pair. */
export function clearPath(sessionKey: string, path: string): void {
  const files = sessions.get(sessionKey);
  if (files !== undefined) {
    files.delete(path);
    if (files.size === 0) sessions.delete(sessionKey);
  }
  const byPath = servedContents.get(sessionKey);
  if (byPath === undefined) return;
  byPath.delete(path);
  if (byPath.size === 0) servedContents.delete(sessionKey);
}

/** Forget every anchor for one session (wipe or shutdown). */
export function clearSession(sessionKey: string): void {
  sessions.delete(sessionKey);
  servedContents.delete(sessionKey);
}

const MIN_FOREIGN_MATCH_LINES = 2;
const MIN_FOREIGN_MATCH_CHARS = 12;

/**
 * Find the longest contiguous served span in another file for this session whose latest-snapshot
 * served lines exactly match a contiguous run of `lines`. Requires at least 2 lines and 12
 * non-whitespace chars, so boilerplate snippets do not trigger. Deterministic tie-break: first
 * file, first line.
 */
export function findForeignServedSpan(
  sessionKey: string,
  excludePath: string,
  lines: readonly string[],
): ForeignServedSpanMatch | undefined {
  if (lines.length < MIN_FOREIGN_MATCH_LINES) return undefined;
  const files = sessions.get(sessionKey);
  const contentsByPath = servedContents.get(sessionKey);
  if (files === undefined || contentsByPath === undefined) return undefined;

  interface LineRow {
    anchor: string;
    text: string;
  }
  const groups: Array<{
    path: string;
    byLine: Map<number, LineRow>;
    byText: Map<string, Array<{ line: number; anchor: string }>>;
  }> = [];

  for (const [path, anchors] of files) {
    if (path === excludePath) continue;
    const state = contentsByPath.get(path);
    if (state === undefined || state.content === undefined) continue;
    const fileLines = splitLines(state.content);
    const byLine = new Map<number, LineRow>();
    for (const [anchor, info] of anchors) {
      if (info.snapshot !== state.snapshot) continue;
      const text = fileLines[info.line - 1];
      if (text === undefined) continue;
      if (!byLine.has(info.line)) byLine.set(info.line, { anchor, text });
    }
    if (byLine.size === 0) continue;
    const byText = new Map<string, Array<{ line: number; anchor: string }>>();
    for (const [line, entry] of byLine) {
      const bucket = byText.get(entry.text);
      if (bucket === undefined) byText.set(entry.text, [{ line, anchor: entry.anchor }]);
      else bucket.push({ line, anchor: entry.anchor });
    }
    groups.push({ path, byLine, byText });
  }

  let best: ForeignServedSpanMatch | undefined;
  for (const group of groups) {
    for (let i = 0; i < lines.length; i++) {
      const starts = group.byText.get(lines[i]!);
      if (starts === undefined) continue;
      for (const start of starts) {
        let len = 1;
        let lastAnchor = start.anchor;
        while (i + len < lines.length) {
          const next = group.byLine.get(start.line + len);
          if (next === undefined || next.text !== lines[i + len]) break;
          len += 1;
          lastAnchor = next.anchor;
        }
        if (len < MIN_FOREIGN_MATCH_LINES) continue;
        const chars = lines
          .slice(i, i + len)
          .join("")
          .replace(/\s+/g, "").length;
        if (chars < MIN_FOREIGN_MATCH_CHARS) continue;
        if (best === undefined || len > best.lineCount) {
          best = {
            path: group.path,
            anchorFrom: start.anchor,
            anchorTo: lastAnchor,
            lineCount: len,
          };
        }
      }
    }
  }
  return best;
}
