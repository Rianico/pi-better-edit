/**
 * SAFETY: edit-diff - row-intrinsic invisible-code-point annotation (issue #231).
 *
 */
import * as Diff from "diff";
import { DIFF_REMOVED_CAP, DIFF_REMOVED_EDGE } from "./constants.js";
import { DomainError } from "./domain-errors.js";
import { HASH_LEN, HASH_SEP } from "./hashline/alphabet.js";
import { hashesForSync } from "./hashline/anchor-allocator.js";
import type { ServedRow } from "./serve-render.js";

import { invisibleName, scanInvisibleLine } from "./file-content/invisible.js";
export type LineEnding = "\r\n" | "\n" | "\r";

export function detectEnding(content: string): LineEnding {
  const lfIdx = content.indexOf("\n");
  if (lfIdx === -1) {
    return content.indexOf("\r") >= 0 ? "\r" : "\n";
  }
  const crlfIdx = content.indexOf("\r\n");
  if (crlfIdx === -1) return "\n";
  return crlfIdx < lfIdx ? "\r\n" : "\n";
}

export function toLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreEndings(text: string, ending: LineEnding): string {
  if (ending === "\r\n") return text.replace(/\n/g, "\r\n");
  if (ending === "\r") return text.replace(/\n/g, "\r");
  return text;
}

/** A stored terminator narrowed to the three known endings; anything else reads as absent. */
export function knownLineEnding(value: string | null | undefined): LineEnding | undefined {
  return value === "\r\n" || value === "\n" || value === "\r" ? value : undefined;
}

/**
 * `bom + restoreEndings(text, ending)` with ending validation: the one serialization
 * undo and cut repair share, so a stored ending outside the known three refuses
 * (`undefined`) instead of guessing a terminator.
 */
export function serializeWithEnding(
  text: string,
  bom: string,
  ending: string | null | undefined,
): string | undefined {
  const known = knownLineEnding(ending);
  return known === undefined ? undefined : bom + restoreEndings(text, known);
}

/** Terminator counts by kind: a CRLF pair counts once, never as CR plus LF. */
export interface LineEndingCounts {
  readonly crlf: number;
  readonly lf: number;
  readonly cr: number;
}

/** One pass over the raw text, counting each terminator kind at its own byte. */
export function countLineEndings(text: string): LineEndingCounts {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0a) {
      lf += 1;
    } else if (code === 0x0d) {
      if (text.charCodeAt(index + 1) === 0x0a) {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    }
  }
  return { crlf, lf, cr };
}

export function stripBOM(content: string): { bom: string; text: string } {
  return content.startsWith("\uFEFF")
    ? { bom: "\uFEFF", text: content.slice(1) }
    : { bom: "", text: content };
}

const SUB_ROW_BYTE_CAP = 200;
const SUB_ROW_CARET = "▲";

function hexToken(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

function entryToken(codePoint: number): string {
  const name = invisibleName(codePoint);
  return name === undefined ? hexToken(codePoint) : `${hexToken(codePoint)} ${name}`;
}

function subRowForLine(line: string, direction: "removed" | "added"): string | undefined {
  const found = scanInvisibleLine(line);
  if (found.length === 0) return undefined;
  const first = found[0]!;
  const entries = found
    .map((occurrence) => `col ${occurrence.column}: ${entryToken(occurrence.codePoint)}`)
    .join("; ");
  const body = `[${entries} ${direction}]`;
  const gutter = " ".repeat(HASH_LEN + 1) + HASH_SEP;
  const caretForm = `${gutter}${" ".repeat(first.column - 1)}${SUB_ROW_CARET} ${body}`;
  if (Buffer.byteLength(caretForm, "utf-8") > SUB_ROW_BYTE_CAP) return `${gutter} ${body}`;
  return caretForm;
}

function fmtDiffLine(prefix: " " | "+" | "-", line: string, hash: string | undefined): string {
  if (hash === undefined) {
    return `${prefix}${" ".repeat(HASH_LEN)}${HASH_SEP}${line}`;
  }
  return `${prefix}${hash}${HASH_SEP}${line}`;
}

/**
 * One diff part's lines as a count plus an accessor (#454 round-1): context
 * edges are ranges over caller-held lines, so a huge common prefix/suffix is
 * never joined into a string and split again to render its boundary rows.
 */
interface PartLines {
  readonly count: number;
  lineAt(index: number): string;
}

type DiffPartLines =
  | { readonly kind: "context"; readonly lines: PartLines }
  | { readonly kind: "added" | "removed"; readonly lines: PartLines };

function linesRange(source: readonly string[], start: number, count: number): PartLines {
  return { count, lineAt: (index) => source[start + index]! };
}

function linesArray(lines: readonly string[]): PartLines {
  return linesRange(lines, 0, lines.length);
}

/**
 * Render the added side of one diff part. Under a dry run the row it would have added has no identity
 * the session could honour, so it prints the empty gutter and records no served row.
 */
function pushAddedLines(
  displayLines: PartLines,
  effectiveNewHashes: string[],
  newLineNum: { value: number },
  output: string[],
  servedRows: ServedRow[],
  dryRun = false,
): void {
  for (let k = 0; k < displayLines.count; k++) {
    const line = displayLines.lineAt(k);
    const hash = dryRun ? undefined : effectiveNewHashes[newLineNum.value - 1];
    output.push(fmtDiffLine("+", line, hash));
    const subRow = subRowForLine(line, "added");
    if (subRow !== undefined) output.push(subRow);
    if (hash !== undefined) servedRows.push({ position: newLineNum.value - 1, hash });
    newLineNum.value++;
  }
}
/**
 * Render the removed side of one diff part. `served` is the pre-batch positional served mirror in
 * ORIGINAL line coordinates: a `null` slot renders its row with the empty gutter, and the rows the
 * deleted-span marker hides are counted as unserved in that marker's own text.
 */
function pushRemovedLines(
  displayLines: PartLines,
  oldContentHashes: string[] | undefined,
  oldLineNum: { value: number },
  output: string[],
  served?: readonly (string | null)[],
): void {
  const emit = (line: string): void => {
    const unserved = served?.[oldLineNum.value - 1] === null;
    const hash = unserved ? undefined : oldContentHashes?.[oldLineNum.value - 1];
    output.push(fmtDiffLine("-", line, hash));
    const subRow = subRowForLine(line, "removed");
    if (subRow !== undefined) output.push(subRow);
    oldLineNum.value++;
  };
  const count = displayLines.count;
  if (count <= DIFF_REMOVED_CAP) {
    for (let k = 0; k < count; k++) emit(displayLines.lineAt(k));
    return;
  }
  const omitted = count - DIFF_REMOVED_EDGE * 2;
  let foldedUnserved = 0;
  for (let k = 0; k < omitted; k++) {
    if (served?.[oldLineNum.value + DIFF_REMOVED_EDGE - 1 + k] === null) foldedUnserved++;
  }
  for (let k = 0; k < DIFF_REMOVED_EDGE; k++) emit(displayLines.lineAt(k));
  // Ref: docs/.archive_adrs/0024-narrow-p2-interior-exposure-cap-removed-diffs.md
  output.push(
    ` - ... [${omitted} lines deleted${foldedUnserved > 0 ? ` (${foldedUnserved} unserved)` : ""}] ...`,
  );
  oldLineNum.value += omitted;
  for (let k = count - DIFF_REMOVED_EDGE; k < count; k++) emit(displayLines.lineAt(k));
}

/** First `n` lines across consecutive context segments, boundary-only. */
function firstContextLines(segments: readonly PartLines[], n: number): string[] {
  const lines: string[] = [];
  for (const segment of segments) {
    for (let k = 0; k < segment.count && lines.length < n; k++) lines.push(segment.lineAt(k));
    if (lines.length >= n) break;
  }
  return lines;
}

/** Last `n` lines across consecutive context segments, boundary-only. */
function lastContextLines(segments: readonly PartLines[], n: number): string[] {
  const lines: string[] = [];
  for (let s = segments.length - 1; s >= 0 && lines.length < n; s--) {
    const segment = segments[s]!;
    for (let k = segment.count - 1; k >= 0 && lines.length < n; k--) lines.push(segment.lineAt(k));
  }
  return lines.reverse();
}

/** The renderer's own line split: `split("\n")` with the trailing empty element dropped. */
function renderLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function partLineCount(value: string): number {
  if (value.length === 0) return 0;
  let count = 0;
  let index = value.indexOf("\n");
  while (index !== -1) {
    count += 1;
    index = value.indexOf("\n", index + 1);
  }
  return value.endsWith("\n") ? count : count + 1;
}

function partsDisagreeByAnchor(
  parts: readonly DiffPartLines[],
  oldHashes: readonly string[],
  newHashes: readonly string[],
): boolean {
  let oldIndex = 0;
  let newIndex = 0;
  for (const part of parts) {
    const count = part.lines.count;
    if (part.kind === "added") {
      newIndex += count;
    } else if (part.kind === "removed") {
      oldIndex += count;
    } else {
      for (let k = 0; k < count; k++) {
        if (oldHashes[oldIndex + k] !== newHashes[newIndex + k]) return true;
      }
      oldIndex += count;
      newIndex += count;
    }
  }
  return false;
}

interface LineMatch {
  readonly oldIndex: number;
  readonly newIndex: number;
}

/**
 * Order-preserving greedy pairing of old lines to new lines by line identity. Old lines are walked
 * ascending and each takes the earliest still-unclaimed new index after the previous match, so the
 * result is a monotone alignment: every matched index pair is used at most once.
 */
function matchLinesByAnchor(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldHashes: readonly string[],
  newHashes: readonly string[],
): LineMatch[] {
  const newIndexesByHash = new Map<string, number[]>();
  for (let j = 0; j < newHashes.length; j++) {
    const hash = newHashes[j]!;
    const indexes = newIndexesByHash.get(hash);
    if (indexes === undefined) newIndexesByHash.set(hash, [j]);
    else indexes.push(j);
  }
  const matches: LineMatch[] = [];
  let lastNewIndex = -1;
  for (let i = 0; i < oldHashes.length; i++) {
    const candidates = newIndexesByHash.get(oldHashes[i]!);
    if (candidates === undefined) continue;
    const newIndex = candidates.find((j) => j > lastNewIndex && newLines[j] === oldLines[i]);
    if (newIndex === undefined) continue;
    matches.push({ oldIndex: i, newIndex });
    lastNewIndex = newIndex;
  }
  return matches;
}

/** Rebuild `parts` from a monotone match list: gaps keep their old/new order, matches merge. */
function rebuildParts(
  oldLines: readonly string[],
  newLines: readonly string[],
  matches: readonly LineMatch[],
): DiffPartLines[] {
  const parts: DiffPartLines[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let contextStart = 0;
  let contextCount = 0;
  const flushContext = (): void => {
    if (contextCount === 0) return;
    parts.push({ kind: "context", lines: linesRange(oldLines, contextStart, contextCount) });
    contextCount = 0;
  };
  for (const match of matches) {
    if (match.oldIndex > oldCursor) {
      flushContext();
      parts.push({
        kind: "removed",
        lines: linesRange(oldLines, oldCursor, match.oldIndex - oldCursor),
      });
    }
    if (match.newIndex > newCursor) {
      flushContext();
      parts.push({
        kind: "added",
        lines: linesRange(newLines, newCursor, match.newIndex - newCursor),
      });
    }
    if (contextCount === 0) contextStart = match.oldIndex;
    contextCount++;
    oldCursor = match.oldIndex + 1;
    newCursor = match.newIndex + 1;
  }
  flushContext();
  if (oldCursor < oldLines.length)
    parts.push({
      kind: "removed",
      lines: linesRange(oldLines, oldCursor, oldLines.length - oldCursor),
    });
  if (newCursor < newLines.length)
    parts.push({
      kind: "added",
      lines: linesRange(newLines, newCursor, newLines.length - newCursor),
    });
  return parts;
}

/**
 * Anchor refinement of the text diff (#326). A context pairing is valid only when both sides name the
 * SAME line identity: Myers pairs byte-identical lines by position, so two equal `dup` lines are
 * interchangeable to it — but not to the anchors, where the replaced line's anchor is retired and the
 * survivor keeps its own. Line identity therefore refines the text pairing, never the reverse.
 *
 * Returns `parts` untouched when no context pair disagrees on identity, and also when nothing matches
 * at all — a rewrite retires every identity, so the text diff is already the best projection there.
 */
function refinePartsByAnchor(
  parts: readonly DiffPartLines[],
  oldLines: readonly string[],
  newLines: readonly string[],
  oldHashes: readonly string[],
  newHashes: readonly string[],
): readonly DiffPartLines[] {
  if (!partsDisagreeByAnchor(parts, oldHashes, newHashes)) return parts;
  const matches = matchLinesByAnchor(oldLines, newLines, oldHashes, newHashes);
  if (matches.length === 0) return parts;
  return rebuildParts(oldLines, newLines, matches);
}

function lineOffsetBefore(lines: readonly string[], content: string, lineIndex: number): number {
  if (lineIndex <= 0) return 0;
  if (lineIndex >= lines.length) return content.length;
  let offset = 0;
  for (let index = 0; index < lineIndex; index++) offset += lines[index]!.length + 1;
  return offset;
}

/** Render-line count of `content` without splitting it (mirrors `renderLines`). */
function renderLineCount(content: string): number {
  if (content === "") return 0;
  let count = 0;
  let index = content.indexOf("\n");
  while (index !== -1) {
    count++;
    index = content.indexOf("\n", index + 1);
  }
  return content.endsWith("\n") ? count : count + 1;
}

/**
 * Convert Myers string parts to line-range parts (#454 round-1). When the
 * caller-held lines cover both contents exactly, every part is a range over
 * them (no split at all); otherwise changed/context spans keep the former
 * split-the-value lines. Cursors start at the trimmed prefix on both sides.
 */
function myersPartsToLines(
  parts: readonly Diff.Change[],
  aligned: boolean,
  oldLines: readonly string[],
  newLines: readonly string[],
  oldStart: number,
  newStart: number,
): DiffPartLines[] {
  const out: DiffPartLines[] = [];
  let oldCursor = oldStart;
  let newCursor = newStart;
  for (const part of parts) {
    const count = partLineCount(part.value);
    if (part.added) {
      out.push({
        kind: "added",
        lines: aligned
          ? linesRange(newLines, newCursor, count)
          : linesArray(renderLines(part.value)),
      });
      newCursor += count;
    } else if (part.removed) {
      out.push({
        kind: "removed",
        lines: aligned
          ? linesRange(oldLines, oldCursor, count)
          : linesArray(renderLines(part.value)),
      });
      oldCursor += count;
    } else {
      out.push({
        kind: "context",
        lines: aligned
          ? linesRange(oldLines, oldCursor, count)
          : linesArray(renderLines(part.value)),
      });
      oldCursor += count;
      newCursor += count;
    }
  }
  return out;
}
/**
 * Common leading/trailing line counts, matching both text and (when supplied) line identity. The
 * suffix is trimmed only when its boundary line identity is unique on both sides: Myers pairs on text
 * alone, so trimming across a repeated identity could change the rendered pairing; a duplicate
 * boundary keeps the untrimmed span for exact parity with whole-file diffing.
 */
function commonEdgeCount(
  oldLines: readonly string[],
  newLines: readonly string[],
  oldHashes: readonly string[] | undefined,
  newHashes: readonly string[] | undefined,
  prefixMayReachEnd: boolean,
): { prefix: number; suffix: number } {
  const max = Math.min(oldLines.length, newLines.length);
  const maxPrefix = prefixMayReachEnd ? max : max - 1;
  let prefix = 0;
  while (
    prefix < maxPrefix &&
    oldLines[prefix] === newLines[prefix] &&
    (oldHashes === undefined || oldHashes[prefix] === newHashes![prefix])
  ) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = max - prefix;
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix] &&
    (oldHashes === undefined ||
      oldHashes[oldLines.length - 1 - suffix] === newHashes![newLines.length - 1 - suffix])
  ) {
    suffix += 1;
  }
  if (suffix > 0) {
    // Ref: docs/.archive_adrs/0024-narrow-p2-interior-exposure-cap-removed-diffs.md — one counting pass per side replaces the former four indexOf/lastIndexOf full-array scans (#454); the verdict is identical (unique iff the count is exactly one).
    const countOccurrences = (values: readonly string[], needle: string): number => {
      let count = 0;
      for (const value of values) if (value === needle) count++;
      return count;
    };
    let uniqueInOld: boolean;
    let uniqueInNew: boolean;
    if (oldHashes !== undefined && newHashes !== undefined) {
      const boundaryHash = oldHashes[oldLines.length - suffix]!;
      uniqueInOld = countOccurrences(oldHashes, boundaryHash) === 1;
      uniqueInNew = countOccurrences(newHashes, boundaryHash) === 1;
    } else {
      const boundary = oldLines[oldLines.length - suffix]!;
      uniqueInOld = countOccurrences(oldLines, boundary) === 1;
      uniqueInNew = countOccurrences(newLines, boundary) === 1;
    }
    if (!uniqueInOld || !uniqueInNew) suffix = 0;
  }
  return { prefix, suffix };
}

/**
 * The alignment `genDiff` renders. Myers text pairing is the base; both sides' anchors refine it only
 * when each array covers its own content line-for-line. Identical leading/trailing lines (with matching
 * identities when anchors are supplied) are split off before Myers runs, so a local edit's Myers work
 * is bounded to its edited interval when the boundary identity is unique. The lines-entry core receives
 * caller-held lines, so no whole-content split runs here; a repeated boundary identity keeps
 * the suffix untrimmed, so an edit with no common prefix can still fall back to whole-content Myers to
 * keep rendered output identical.
 */

function diffPartsFromLines(
  oldContent: string,
  newContent: string,
  oldLines: readonly string[],
  newLines: readonly string[],
  oldContentHashes: string[] | undefined,
  newContentHashes: string[] | undefined,
): readonly DiffPartLines[] {
  const anchorsCoverLines =
    Array.isArray(oldContentHashes) &&
    Array.isArray(newContentHashes) &&
    oldContentHashes.length === oldLines.length &&
    newContentHashes.length === newLines.length;
  const finalNewlineMatches = oldContent.endsWith("\n") === newContent.endsWith("\n");
  const trimHashes = anchorsCoverLines && finalNewlineMatches;
  const bounds = finalNewlineMatches
    ? commonEdgeCount(
        oldLines,
        newLines,
        trimHashes ? oldContentHashes : undefined,
        trimHashes ? newContentHashes : undefined,
        oldContent.endsWith("\n") || oldLines.length === newLines.length,
      )
    : { prefix: 0, suffix: 0 };
  const aligned =
    oldLines.length === renderLineCount(oldContent) &&
    newLines.length === renderLineCount(newContent);
  let parts: DiffPartLines[];
  if (bounds.prefix === 0 && bounds.suffix === 0) {
    parts = myersPartsToLines(
      Diff.diffLines(oldContent, newContent),
      aligned,
      oldLines,
      newLines,
      0,
      0,
    );
  } else {
    const oldStart = lineOffsetBefore(oldLines, oldContent, bounds.prefix);
    const oldEnd = lineOffsetBefore(oldLines, oldContent, oldLines.length - bounds.suffix);
    const newStart = lineOffsetBefore(newLines, newContent, bounds.prefix);
    const newEnd = lineOffsetBefore(newLines, newContent, newLines.length - bounds.suffix);
    const middle = myersPartsToLines(
      Diff.diffLines(oldContent.slice(oldStart, oldEnd), newContent.slice(newStart, newEnd)),
      aligned,
      oldLines,
      newLines,
      bounds.prefix,
      bounds.prefix,
    );
    // Ref: docs/adr/0018-mutation-pipeline-phase-ordering-is-the-atomicity-contract.md — common edges ride as ranges over caller-held lines (#454 round-1); the renderer coalesces consecutive context parts, so no merged edge string is built or split.
    parts = [
      ...(bounds.prefix > 0
        ? [{ kind: "context", lines: linesRange(oldLines, 0, bounds.prefix) } as DiffPartLines]
        : []),
      ...middle,
      ...(bounds.suffix > 0
        ? [
            {
              kind: "context",
              lines: linesRange(oldLines, oldLines.length - bounds.suffix, bounds.suffix),
            } as DiffPartLines,
          ]
        : []),
    ];
  }
  if (!anchorsCoverLines) return parts;
  return refinePartsByAnchor(
    parts,
    oldLines,
    newLines,
    oldContentHashes as string[],
    newContentHashes as string[],
  );
}

function collectUnservedRemoved(
  displayLines: PartLines,
  firstOldLine: number,
  served: readonly (string | null)[] | undefined,
  out: number[],
): void {
  if (served === undefined) return;
  for (let k = 0; k < displayLines.count; k++) {
    const line = firstOldLine + k;
    if (served[line - 1] === null) out.push(line);
  }
}
/**
 * genDiff is the single diff projection (#169). Every emitted row's anchor equals the true new-file line content hash at that position; removed rows carry the true old-file hash when old hashes are provided. Markers hide exactly their span:
 * ` ... [N lines untouched] ...` advances both cursors past N hidden rows, keeping every FOLLOWING emitted anchor at its true file position (whether those rows are addressable is a property of the serve that carries this projection, not of this renderer), and
 * ` - ... [N lines deleted] ...` advances the old cursor past N deleted rows (cursor-exact); a served mirror adds the unserved count.
 * Collapse invariant: a middle gap smaller than 2×context renders whole (#166/#172); at context 0 every non-empty middle gap collapses to a single counted marker (#170); bare ` ...` appears only at leading/trailing edges; added spans are never collapsed. `servedRows` mirror exactly the rendered context/addition rows (position + hash); a `dryRun` records none and blanks its added gutters, because a run that commits nothing serves nothing.
 * `firstChangedLine`/`lastChangedLine` bracket the changed new-content lines (1-indexed, `lastChangedLine >= firstChangedLine` whenever either is set); a pure deletion names the position where the removed text sat, so an end-of-file deletion may name one line past the last new line, and both are absent on a no-op.
 */
export interface GenDiffResult {
  diff: string;
  firstChangedLine: number | undefined;
  lastChangedLine: number | undefined;
  servedRows: ServedRow[];
  /**
   * Every removed OLD line the pre-batch served mirror marks `null`, ascending, independent of the
   * fold cap the rendered diff applies. Empty when no mirror is supplied or every removed line was
   * served.
   */
  unservedRemovedLines: number[];
  /**
   * Every removed OLD line in the whole diff, whatever the mirror says and whatever the fold cap
   * renders. It is the replaced-span denominator a message quotes, so it never shrinks when the
   * renderer folds rows away.
   */
  removedLineCount: number;
}

/**
 * Zero-split entry point (#454): the caller hands over lines it already holds (the
 * mutation pipeline's `LineTable`s) instead of splitting both contents again.
 * Lines follow `splitLines` semantics; the empty-content case adapts to the
 * renderer's trailing-drop split (`""` renders zero lines) internally.
 */
export interface GenDiffFromLinesInput {
  oldContent: string;
  newContent: string;
  oldLines: readonly string[];
  newLines: readonly string[];
  contextLines?: number | undefined;
  newContentHashes?: string[] | undefined;
  oldContentHashes?: string[] | undefined;
  filePath?: string | undefined;
  served?: readonly (string | null)[] | undefined;
  dryRun?: boolean | undefined;
}

export function genDiffFromLines(input: GenDiffFromLinesInput): GenDiffResult {
  const {
    oldContent,
    newContent,
    oldLines,
    newLines,
    contextLines = 2,
    newContentHashes,
    oldContentHashes,
    filePath,
    served,
    dryRun = false,
  } = input;
  const oldRenderLines = oldContent === "" ? [] : oldLines;
  const newRenderLines = newContent === "" ? [] : newLines;
  const effectiveNewHashes =
    newContentHashes ??
    (filePath === undefined
      ? (() => {
          throw new DomainError("E_INTERNAL_INVARIANT", {
            message: "genDiff requires precomputed hashes or a file path.",
          });
        })()
      : hashesForSync(newContent, filePath));

  const parts = diffPartsFromLines(
    oldContent,
    newContent,
    oldRenderLines,
    newRenderLines,
    oldContentHashes,
    newContentHashes,
  );
  const output: string[] = [];
  const servedRows: ServedRow[] = [];
  let newLineNum = 1;
  let oldLineNum = 1;
  let lastWasChange = false;
  let firstChangedLine: number | undefined;
  let lastChangedLine: number | undefined;
  const unservedRemovedLines: number[] = [];
  let removedLineCount = 0;

  const emitContextLine = (line: string): void => {
    const hash = effectiveNewHashes[newLineNum - 1];
    output.push(fmtDiffLine(" ", line, hash));
    if (hash !== undefined && !dryRun) servedRows.push({ position: newLineNum - 1, hash });
    newLineNum++;
    oldLineNum++;
  };
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.kind !== "context") {
      if (firstChangedLine === undefined) firstChangedLine = newLineNum;
      if (part.kind === "added") {
        const n = { value: newLineNum };
        pushAddedLines(part.lines, effectiveNewHashes, n, output, servedRows, dryRun);
        newLineNum = n.value;
        lastChangedLine = newLineNum - 1;
      } else {
        const o = { value: oldLineNum };
        collectUnservedRemoved(part.lines, oldLineNum, served, unservedRemovedLines);
        pushRemovedLines(part.lines, oldContentHashes, o, output, served);
        removedLineCount += part.lines.count;
        oldLineNum = o.value;
        lastChangedLine = newLineNum;
      }
      if (lastChangedLine < (firstChangedLine ?? lastChangedLine))
        lastChangedLine = firstChangedLine;
      lastWasChange = true;
      continue;
    }
    // Ref: docs/adr/0018-mutation-pipeline-phase-ordering-is-the-atomicity-contract.md — consecutive context parts form ONE run (#454 round-1): only boundary rows materialize; the interior advances cursors by count alone.
    const segments: PartLines[] = [part.lines];
    let runEnd = i + 1;
    while (runEnd < parts.length && parts[runEnd]!.kind === "context") {
      segments.push(parts[runEnd]!.lines);
      runEnd++;
    }
    const total = segments.reduce((sum, segment) => sum + segment.count, 0);
    const nextPartIsChange = runEnd < parts.length;
    if (lastWasChange || nextPartIsChange) {
      let showFirst = 0;
      let showLast = 0;
      let skipStart = 0;
      let skipMiddle = 0;
      let skipEnd = 0;
      if (!lastWasChange) {
        showLast = Math.min(total, contextLines);
        skipStart = total - showLast;
      } else if (nextPartIsChange && total > contextLines * 2) {
        showFirst = contextLines;
        showLast = contextLines;
        skipMiddle = total - contextLines * 2;
      } else if (!nextPartIsChange && total > contextLines) {
        showFirst = contextLines;
        skipEnd = total - contextLines;
      } else {
        showFirst = total;
      }
      if (skipStart > 0) {
        output.push(" ...");
        newLineNum += skipStart;
        oldLineNum += skipStart;
      }
      for (const line of firstContextLines(segments, showFirst)) emitContextLine(line);
      if (skipMiddle > 0) {
        output.push(` ... [${skipMiddle} lines untouched] ...`);
        newLineNum += skipMiddle;
        oldLineNum += skipMiddle;
      }
      for (const line of lastContextLines(segments, showLast)) emitContextLine(line);
      newLineNum += skipEnd;
      oldLineNum += skipEnd;
    } else {
      newLineNum += total;
      oldLineNum += total;
    }
    i = runEnd - 1;
    lastWasChange = false;
  }

  return {
    diff: output.join("\n"),
    firstChangedLine,
    lastChangedLine,
    servedRows,
    unservedRemovedLines,
    removedLineCount,
  };
}

/**
 * Content-string entry point, kept for existing callers: splits both sides through
 * `renderLines` and delegates to the zero-split core, byte-identical by construction.
 */
export function genDiff(
  oldContent: string,
  newContent: string,
  contextLines = 2,
  newContentHashes?: string[],
  oldContentHashes?: string[],
  filePath?: string,
  served?: readonly (string | null)[],
  dryRun = false,
): GenDiffResult {
  return genDiffFromLines({
    oldContent,
    newContent,
    oldLines: renderLines(oldContent),
    newLines: renderLines(newContent),
    contextLines,
    newContentHashes,
    oldContentHashes,
    filePath,
    served,
    dryRun,
  });
}
