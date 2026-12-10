import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { stripBOM, toLF } from "../edit-diff.js";
import {
  AUTO_READ_MAX,
  MAX_READ_WINDOWS,
  SEARCH_MAX_MATCHES,
  SERVED_MAX_LINES,
} from "../constants.js";
import { fmtServedRows, type ServedRow } from "../served-session/serve-render.js";
import { commitServe } from "../served-session/serve-commit.js";
import { snapshotHashFor } from "../snapshot-store";
import { BASH_VIEW_LABEL } from "../bash-view-banner.js";
import { formatPageHeader } from "../file-content/served-header.js";
import type { ContentLine, DisplayTransform, ViewOp } from "../bash-classifier.js";
import { notifyBashViewOnce } from "./bash-notice.js";
import { singleTextBlock } from "./bash-parse.js";
import type { BashDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";

/** `cat -n`/`nl -ba` stdout row: blank-padded 1-indexed number, a tab, the line content. */
const NUMBERED_STDOUT_LINE = /^\s*(\d+)\t([\s\S]*)$/;
/**
 * `wc -l` stdout is the count ALONE (item 11). GNU pads to a fixed width when it
 * names a file (`   12 f`), so both `12\n` and `   12\n` are accepted
 * for a piped count; a second field, a non-number or an empty stdout fails the gate.
 */
const COUNT_STDOUT_LINE = /^\s*(\d+)\s*$/;

/**
 * The header states the order whenever a consumer reordered the stream — a sorted
 * or adjacent-deduped render is not the file's own order, and the model reads the header to
 * know which coordinates it holds. The order suffix is empty for every order-preserving fold
 * (so the item-9/item-10 headers stay byte-identical), and `count` names itself instead.
 */
function viewHeader(filePath: string, ops: readonly ViewOp[], count: number): string {
  if (ops.some((op) => op.kind === "count")) {
    return `[${BASH_VIEW_LABEL}: ${filePath} (count: ${count})]`;
  }
  const markers: string[] = [];
  if (ops.some((op) => op.kind === "sortUnique")) markers.push("sorted");
  if (ops.some((op) => op.kind === "uniq")) markers.push("adjacent-dedup");
  const order = markers.length === 0 ? "" : `, ${markers.join(", ")}`;
  return `[${BASH_VIEW_LABEL}: ${filePath} (${count} ${count === 1 ? "line" : "lines"}${order})]`;
}

/**
 * Parse one `cat -n` / `nl -ba` full-file stdout into content lines. Fails closed
 * (`undefined`) unless EVERY non-trailing-newline row matches the shared numbered
 * geometry — ONE parser for both spellings (they are the same view). The numeric
 * field is display geometry: it is validated only for strict `1..L` sequencing and
 * never used as a lease coordinate (leases come from re-read positions).
 */
function parseNumberedStdout(observed: string): string[] | undefined {
  const lines = observed.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return undefined;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const parsed = NUMBERED_STDOUT_LINE.exec(lines[i]);
    if (!parsed) return undefined;
    if (Number(parsed[1]) !== i + 1) return undefined;
    out.push(parsed[2]);
  }
  return out;
}

export async function servePureViewBlock(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  view: {
    filePath: string;
    baseDir?: string;
    ops: ViewOp[];
    lineNumbered?: boolean;
    display?: DisplayTransform;
  },
  rawText: string | undefined,
): Promise<{ content: ServedBlocks } | undefined> {
  const { filePath, baseDir, ops, lineNumbered, display } = view;
  const isNumbered = lineNumbered === true;
  const { applySliceOps, isContentOp, isSliceOp } = await import("../bash-classifier.js");
  if (isNumbered && ops.length !== 0) return undefined;
  if (display !== undefined && (isNumbered || ops.some(isContentOp))) return undefined;
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  const effCwd = baseDir === undefined ? ctx.cwd : deps.toCwd(baseDir, ctx.cwd);
  const resolvedPath = await deps.resolveTarget(deps.toCwd(filePath, effCwd));
  await deps.valAccess(resolvedPath, filePath);
  const file = await deps.loadFileKindAndText(resolvedPath, {
    maxLines: SERVED_MAX_LINES,
    displayPath: filePath,
  });
  if (file.kind !== "text") return undefined;
  const { normalized, fileHashes, absolutePath, originalEnding } = await deps.readNormFile(
    filePath,
    effCwd,
    {
      maxLines: SERVED_MAX_LINES,
      preloadedFile: file,
    },
  );
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  const allLines = deps.visLines(normalized);
  if (ops.some(isContentOp)) {
    return await serveContentView(deps, event, ctx, {
      filePath,
      absolutePath,
      normalized,
      fileHashes,
      allLines,
      ops,
      observedText: rawText,
    });
  }
  const intervals = applySliceOps(ops.filter(isSliceOp), allLines.length);
  if (intervals.length === 0 || intervals.length > MAX_READ_WINDOWS) return undefined;
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  if (typeof rawText !== "string") return undefined;
  const stdoutText: string = rawText;
  const sliceLines: string[] = [];
  for (const iv of intervals) sliceLines.push(...allLines.slice(iv.lo - 1, iv.hi));
  const joinedSlice = sliceLines.join("\n");
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  const observedText = toLF(stripBOM(stdoutText).text);
  if (display !== undefined) {
    // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
    if (originalEnding === "\r") return undefined;
    const rawContent = file.text;
    if (rawContent.replace(/\r\n/g, "").includes("\r")) return undefined;
    const rawLines = rawContent.split("\n");
    const rawSelected: string[] = [];
    for (const iv of intervals) {
      rawSelected.push(...rawLines.slice(iv.lo - 1, iv.hi));
    }
    if (rawSelected.length === 0) return undefined;
    const lastSelected = intervals[intervals.length - 1];
    const trailingNewline =
      lastSelected !== undefined &&
      (lastSelected.hi < rawLines.length - 1 || rawContent.endsWith("\n"));
    const rawHead = rawSelected.join("\n") + (trailingNewline ? "\n" : "");
    const transformed = await deps.runDisplayTransform(display, rawHead);
    if (transformed === undefined) return undefined;
    // Ref: docs/.archive_adrs/0033-bash-view-interception.md
    // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
    if (toLF(stripBOM(transformed).text) !== observedText) return undefined;
  } else if (isNumbered) {
    const deNumbered = parseNumberedStdout(observedText);
    if (deNumbered === undefined) return undefined;
    if (deNumbered.length !== allLines.length) return undefined;
    for (let i = 0; i < allLines.length; i++) {
      if (deNumbered[i] !== allLines[i]) return undefined;
    }
  } else if (observedText !== joinedSlice && observedText !== `${joinedSlice}\n`) {
    return undefined;
  }
  const preview = await deps.fmtReadPreview(
    normalized,
    {
      windows: intervals.map((iv) => ({ offset: iv.lo, limit: iv.hi - iv.lo + 1 })),
    },
    fileHashes,
    absolutePath,
    DEFAULT_MAX_BYTES,
    AUTO_READ_MAX,
  );
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  if (preview.truncation !== undefined) return undefined;
  if (preview.served.length === 0) return undefined;
  const sessionKey = deps.sessionKeyFor(ctx);
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  await commitServe({
    sessionKey,
    path: absolutePath,
    servedRows: preview.served,
    contentHash: snapshotHashFor(normalized),
    spans: { kind: "rows" },
    source: "auto-read",
    content: normalized,
    record: { kind: "diff" },
    recorder: deps.recordDiffServes,
  });
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  notifyBashViewOnce(ctx, sessionKey);
  const [firstInterval] = intervals;
  const lastInterval = intervals[intervals.length - 1];
  const header = formatPageHeader({
    label: BASH_VIEW_LABEL,
    file: filePath,
    totalLines: allLines.length,
    ...(intervals.length === 1 && firstInterval !== undefined && lastInterval !== undefined
      ? { shownRange: { startLine: firstInterval.lo, endLine: lastInterval.hi } }
      : {}),
  });
  const disclosure =
    display === undefined ? "" : `[${display.label} rendering dropped; raw rows served]\n`;
  return { content: [{ type: "text", text: `${header}\n${disclosure}${preview.text}` }] };
}

// Ref: docs/.archive_adrs/0033-bash-view-interception.md
async function serveContentView(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  input: {
    filePath: string;
    absolutePath: string;
    normalized: string;
    fileHashes: string[];
    allLines: string[];
    ops: ViewOp[];
    observedText?: string | undefined;
  },
): Promise<{ content: ServedBlocks } | undefined> {
  const { applyViewOps } = await import("../bash-classifier.js");
  const stdoutText = input.observedText ?? singleTextBlock(event);
  if (stdoutText === undefined) return undefined;
  const observedText = toLF(stripBOM(stdoutText).text);
  const survivors = applyViewOps(
    input.ops,
    input.allLines.map((text, index) => ({ line: index + 1, text })),
  );
  if (survivors.length === 0 || survivors.length > SEARCH_MAX_MATCHES) return undefined;
  let rows: ContentLine[];
  if (input.ops.some((op) => op.kind === "count")) {
    const observed = COUNT_STDOUT_LINE.exec(observedText);
    if (observed === null || Number(observed[1]) !== survivors.length) return undefined;
    rows = [...survivors].sort((left, right) => left.line - right.line);
  } else {
    const joined = survivors.map((entry) => entry.text).join("\n");
    if (observedText !== joined && observedText !== `${joined}\n`) return undefined;
    rows = survivors;
  }
  const servedRows: ServedRow[] = [];
  for (const entry of rows) {
    const hash = input.fileHashes[entry.line - 1];
    if (hash === undefined) return undefined;
    servedRows.push({ position: entry.line - 1, hash });
  }
  const sessionKey = deps.sessionKeyFor(ctx);
  await commitServe({
    sessionKey,
    path: input.absolutePath,
    servedRows,
    contentHash: snapshotHashFor(input.normalized),
    spans: { kind: "rows" },
    source: "auto-read",
    content: input.normalized,
    record: { kind: "diff" },
    recorder: deps.recordDiffServes,
  });
  notifyBashViewOnce(ctx, sessionKey);
  const count = servedRows.length;
  return {
    content: [
      {
        type: "text",
        text: `${viewHeader(input.filePath, input.ops, count)}\n${fmtServedRows(servedRows, input.allLines)}`,
      },
    ],
  };
}
