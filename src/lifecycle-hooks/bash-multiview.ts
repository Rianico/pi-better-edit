import { stripBOM, toLF } from "../edit-diff.js";
import { applySliceOps } from "../bash-classifier.js";
import { resolveBashMultiFileSettings } from "../bash-multifile-config.js";
import { fmtServedRows, type ServedRow } from "../served-session/serve-render.js";
import { commitServe } from "../served-session/serve-commit.js";
import { snapshotHashFor } from "../snapshot-store";
import { BASH_VIEW_LABEL } from "../bash-view-banner.js";
import { formatPageHeader } from "../file-content/served-header.js";
import { reportWarning } from "../diagnostics.js";
import type { BashMultiView } from "../bash-classifier.js";
import { notifyBashViewOnce } from "./bash-notice.js";
import { singleTextBlock } from "./bash-parse.js";
import { loadTextTarget } from "./bash-target.js";
import type { BashDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";

/**
 * (docs/.archive_adrs/0049-multi-file-bash-views.md M3) one selected row of the concatenated stream: which page it belongs to, its
 * file-relative line, its stream line, and the bytes the re-read file holds there.
 */
interface MultiViewStreamRow {
  readonly fileIndex: number;
  readonly fileLine: number;
  readonly streamLine: number;
  readonly text: string;
}

/**
 * (docs/.archive_adrs/0049-multi-file-bash-views.md M3) boundaries are LINE COUNTS. The operands are laid end to end; each file owns
 * `[start, start + count - 1]` of the stream, and a stream line maps to a file line by subtracting
 * that start. No byte arithmetic and no content matching is involved, so a `sed` range spanning files
 * (M5) is just interval intersection. A file with no selected line keeps an empty page (M4).
 *
 * `undefined` means the selection is not provable as ONE page per file: a stream line outside every
 * file, or a DISJOINT selection inside one file (one page header names one contiguous range, M5).
 */
function multiViewSelection(
  lineCounts: readonly number[],
  intervals: ReadonlyArray<{ lo: number; hi: number }>,
): number[][] | undefined {
  const starts: number[] = [];
  let next = 1;
  for (const count of lineCounts) {
    starts.push(next);
    next += count;
  }
  const selected: number[][] = lineCounts.map(() => []);
  for (const interval of intervals) {
    for (let streamLine = interval.lo; streamLine <= interval.hi; streamLine++) {
      const index = starts.findIndex((start, fileIndex) => {
        const count = lineCounts[fileIndex] ?? 0;
        return count > 0 && streamLine >= start && streamLine < start + count;
      });
      if (index === -1) return undefined;
      selected[index]!.push(streamLine - starts[index]! + 1);
    }
  }
  for (const lines of selected) {
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (first === undefined || last === undefined) continue;
    if (last - first + 1 !== lines.length) return undefined;
  }
  return selected;
}

/**
 * (docs/.archive_adrs/0049-multi-file-bash-views.md M3) the stream rows in stream order, built from the RE-READ files — the observed
 * stdout is compared against these bytes, so every served row is byte-identical to its disk slice by
 * construction. `undefined` when the layout and the bytes disagree (an impossible state, refused).
 */
function multiViewStreamRows(
  files: ReadonlyArray<{ allLines: readonly string[] }>,
  selected: ReadonlyArray<readonly number[]>,
): MultiViewStreamRow[] | undefined {
  const rows: MultiViewStreamRow[] = [];
  let streamStart = 1;
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const allLines = files[fileIndex]?.allLines ?? [];
    for (const fileLine of selected[fileIndex] ?? []) {
      const text = allLines[fileLine - 1];
      if (text === undefined) return undefined;
      rows.push({ fileIndex, fileLine, streamLine: streamStart + fileLine - 1, text });
    }
    streamStart += allLines.length;
  }
  return rows;
}

/**
 * The candidate observed renders of one multi-file view, byte-exact and trailing-newline free.
 *
 * Two numbering candidates (docs/.archive_adrs/0049-multi-file-bash-views.md M3): the numbering transform is `cat -n` / `nl -ba`, and the
 * STREAM numbering is continuous while GNU `cat -n`/`nl` implement exactly that — but a per-file
 * restart is what BSD `cat -n` prints, and `nl` there refuses multiple operands. Both renders are
 * pure functions of line counts, so admitting either is still a length-derived proof: the observed
 * bytes choose which convention ran, and a stream that matches neither fails closed.
 */
function multiViewExpectedTexts(
  rows: readonly MultiViewStreamRow[],
  lineNumbered: boolean,
): string[] {
  const plain = rows.map((row) => row.text).join("\n");
  if (!lineNumbered) return [plain];
  const numbered = (number: (row: MultiViewStreamRow) => number): string =>
    rows.map((row) => `${String(number(row)).padStart(6)}\t${row.text}`).join("\n");
  const continuous = numbered((row) => row.streamLine);
  const perFile = numbered((row) => row.fileLine);
  return perFile === continuous ? [continuous] : [continuous, perFile];
}

// Ref: docs/.archive_adrs/0049-multi-file-bash-views.md
export async function handleBashMultiView(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  view: BashMultiView,
): Promise<{ content: ServedBlocks } | undefined> {
  const caps = resolveBashMultiFileSettings(ctx.cwd, (reason) =>
    reportWarning("lifecycle-hooks", reason),
  );
  if (view.filePaths.length < 2 || view.filePaths.length > caps.maxFiles) return undefined;
  const effCwd = view.baseDir === undefined ? ctx.cwd : deps.toCwd(view.baseDir, ctx.cwd);
  const files: Array<{
    display: string;
    absolutePath: string;
    normalized: string;
    allLines: string[];
    fileHashes: string[];
  }> = [];
  for (const display of view.filePaths) {
    const target = await loadTextTarget(deps, display, effCwd);
    if (target === undefined) return undefined;
    if (target.normalized !== "" && !target.normalized.endsWith("\n")) return undefined;
    files.push({ display, ...target });
  }
  const lineCounts = files.map((file) => file.allLines.length);
  const totalLines = lineCounts.reduce((sum, count) => sum + count, 0);
  const selected = multiViewSelection(lineCounts, applySliceOps(view.ops, totalLines));
  if (selected === undefined) return undefined;
  const rows = multiViewStreamRows(files, selected);
  if (rows === undefined) return undefined;
  if (rows.length === 0) return undefined;
  if (rows.length > caps.maxRows) return undefined;
  const stdoutText = singleTextBlock(event);
  if (stdoutText === undefined) return undefined;
  const observed = toLF(stripBOM(stdoutText).text);
  // Ref: docs/.archive_adrs/0033-bash-view-interception.md
  // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
  const expected = multiViewExpectedTexts(rows, view.lineNumbered === true);
  if (!expected.some((text) => observed === text || observed === `${text}\n`)) {
    return undefined;
  }

  const pages: Array<{
    header: string;
    servedRows: ServedRow[];
    file: (typeof files)[number];
  }> = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index]!;
    const lines = selected[index] ?? [];
    const servedRows: ServedRow[] = [];
    for (const line of lines) {
      const hash = file.fileHashes[line - 1];
      if (hash === undefined) return undefined;
      servedRows.push({ position: line - 1, hash });
    }
    const first = lines[0];
    const last = lines[lines.length - 1];
    const wholeFile =
      first === 1 && last === file.allLines.length && lines.length === file.allLines.length;
    pages.push({
      file,
      servedRows,
      header: formatPageHeader({
        label: BASH_VIEW_LABEL,
        file: file.display,
        totalLines: servedRows.length === 0 ? 0 : file.allLines.length,
        ...(wholeFile || first === undefined || last === undefined
          ? {}
          : { shownRange: { startLine: first, endLine: last } }),
      }),
    });
  }

  const sessionKey = deps.sessionKeyFor(ctx);
  const sections: string[] = [];
  for (const page of pages) {
    if (page.servedRows.length > 0) {
      await commitServe({
        sessionKey,
        path: page.file.absolutePath,
        servedRows: page.servedRows,
        contentHash: snapshotHashFor(page.file.normalized),
        spans: { kind: "rows" },
        source: "auto-read",
        content: page.file.normalized,
        record: { kind: "diff" },
        recorder: deps.recordDiffServes,
      });
    }
    const rowsText = fmtServedRows(page.servedRows, page.file.allLines);
    sections.push(rowsText === "" ? page.header : `${page.header}\n${rowsText}`);
  }
  notifyBashViewOnce(ctx, sessionKey);
  return { content: [{ type: "text", text: sections.join("\n") }] };
}
