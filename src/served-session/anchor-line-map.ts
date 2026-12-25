/**
 * SAFETY: AnchorLineMap — in-memory anchor line hint for the resolved edit range (#377).
 * Shape: sessionKey -> path -> anchor -> { line, snapshot }, plus per-anchor served
 * line slices per (session, path) for duplicate-span hints (#454: slices, never the
 * full served content). No SQL, no I/O, no async.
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
type ServedContentState = { snapshot: string; lineTexts: Map<string, string> };
const servedContents = new Map<string, Map<string, ServedContentState>>();

/**
 * Record the served line for one anchor. The newest serve of the anchor wins.
 * `lineText` is that anchor's own served line slice (#454), not the full content;
 * omit it for text-less serves (the anchor is recorded without a span hint slice).
 */
export function recordAnchorLine(
  sessionKey: string,
  path: string,
  anchor: string,
  line: number,
  snapshot: string,
  lineText?: string,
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
    current = { snapshot, lineTexts: new Map() };
    byPath.set(path, current);
  } else if (current.snapshot !== snapshot) {
    current.snapshot = snapshot;
    current.lineTexts.clear();
  }
  if (lineText !== undefined) current.lineTexts.set(anchor, lineText);
}

/**
 * One-pass extraction of served line slices (#454): walks `content` once up to the
 * largest requested 1-based line and returns each requested line's text. Callers
 * pass slices to `recordAnchorLine` instead of the full content per row.
 */
export function sliceServedLines(
  content: string,
  lines1Based: readonly number[],
): Map<number, string> {
  const wanted = new Set(lines1Based);
  const slices = new Map<number, string>();
  if (wanted.size === 0) return slices;
  let maxLine = 0;
  for (const line of wanted) if (line > maxLine) maxLine = line;
  let line = 1;
  let start = 0;
  for (;;) {
    const breakAt = content.indexOf("\n", start);
    // Ref: docs/spec/search-and-read-evolution.md — a trailing LF ends the last split line; the phantom line after it does not exist and must not be stored.
    if (breakAt === -1 && start >= content.length && line > 1) break;
    const end = breakAt === -1 ? content.length : breakAt;
    if (wanted.has(line)) slices.set(line, content.slice(start, end));
    if (breakAt === -1 || line >= maxLine) break;
    line++;
    start = breakAt + 1;
  }
  return slices;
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
  servedContents.get(sessionKey)?.get(path)?.lineTexts.delete(anchor);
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
    if (state === undefined || state.lineTexts.size === 0) continue;
    const byLine = new Map<number, LineRow>();
    for (const [anchor, info] of anchors) {
      if (info.snapshot !== state.snapshot) continue;
      const text = state.lineTexts.get(anchor);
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
