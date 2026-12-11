import { assertNever } from "../utils.js";
import { SEARCH_MAX_MATCHES, SEARCH_MAX_TOTAL_ROWS } from "../constants.js";
import type { ServedRow } from "../served-session/serve-render.js";
import type { BashSearchContext, SliceOp } from "../bash-classifier.js";
import type { ToolResultEvent } from "./types.js";

/** One `FILE:LINE:content` row of a multi-file / recursive search (item 10). The file
 * field is non-greedy, so a path that itself contains `:` still parses (`a:b.txt:3:x`). */
const MULTI_SEARCH_STDOUT_LINE = /^(.+?):(\d+):([\s\S]*)$/;

/**
 * Parse the `FILE:LINE:content` triples of a multi-file or recursive search (item 10).
 * Fails closed (`undefined`) unless EVERY row is a triple with a 1-indexed line — the same
 * all-or-nothing geometry rule `parseSearchStdout` applies — so a single-geometry row, a
 * heading, or a match count is never mistaken for the admitted shape.
 */
export function parseTripleStdout(
  observed: string,
): Array<{ file: string; line: number; content: string }> | undefined {
  const lines = observed.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return undefined;
  const matches: Array<{ file: string; line: number; content: string }> = [];
  for (const text of lines) {
    const parsed = MULTI_SEARCH_STDOUT_LINE.exec(text);
    if (!parsed) return undefined;
    const line = Number(parsed[2]);
    if (!Number.isSafeInteger(line) || line < 1) return undefined;
    matches.push({ file: parsed[1] ?? "", line, content: parsed[3] ?? "" });
  }
  return matches;
}

/** Exactly one text block, the attribution rule every seam applies (item 10). */
export function singleTextBlock(event: ToolResultEvent): string | undefined {
  const block = Array.isArray(event.content) ? event.content : undefined;
  return block?.length === 1 && block[0]?.type === "text" ? block[0].text : undefined;
}

/**
 * The recursive-walk exclusion list, stated rather than inferred (item 10): no directory
 * whose name is hidden (leading `.`, which covers `.git`) and none named `node_modules` is ever
 * descended into. Exclusions gate DESCENT only — an explicitly named operand is still honored,
 * because the operator asked for that path.
 */
const SEARCH_WALK_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules"]);

export function isWalkableDirName(name: string): boolean {
  if (name.startsWith(".")) return false;
  return !SEARCH_WALK_EXCLUDED_DIR_NAMES.has(name);
}

/** `grep -n`/`rg --line-number` stdout row: a 1-indexed line number, a colon, the matched text. */
const SEARCH_STDOUT_LINE = /^(\d+):([\s\S]*)$/;
/** (docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md D3) one parsed search row and which geometry printed it. */
export interface SearchStdoutRow {
  line: number;
  kind: "match" | "context";
  content: string;
}
/** `grep -n -C`/`rg --line-number -C` CONTEXT row: line number, `-`, the line's own bytes. */
const SEARCH_STDOUT_CONTEXT_LINE = /^(\d+)-([\s\S]*)$/;
/** The group separator `grep -C`/`rg -C` print between non-contiguous context groups. */
const SEARCH_STDOUT_GROUP_SEPARATOR = "--";

/**
 * Parse the rows of a line-numbered single-file search. Fails closed (`undefined`) unless every row is
 * the admitted geometry, so a filename prefix, a match count, a heading or any other `grep`/`rg` shape
 * is never mistaken for it. The only empty line tolerated is the trailing newline every search emits.
 *
 * (docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md D3 — context searches) a row is a MATCH (`LINE:content`) or — only when the command
 * asked for a window — one of that match's CONTEXT lines (`LINE-content`), and non-contiguous groups
 * are separated by a bare `--`. The first field is the maximal leading digit run and the very next byte
 * decides the kind, so the split is deterministic: unlike `FILE:LINE:content`, whose prefix may itself
 * contain `:`, there is no second reading to enumerate. Context geometry is admitted ONLY when it was
 * asked for — a `--` or `LINE-content` row in a plain search's stdout is foreign output, not evidence.
 */
export function parseSearchStdout(
  observed: string,
  options?: { context: true },
): SearchStdoutRow[] | undefined {
  const context = options?.context === true;
  const lines = observed.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return undefined;
  const rows: SearchStdoutRow[] = [];
  for (const text of lines) {
    if (context && text === SEARCH_STDOUT_GROUP_SEPARATOR) continue;
    const matched = SEARCH_STDOUT_LINE.exec(text);
    if (matched !== null) {
      const line = Number(matched[1]);
      if (!Number.isSafeInteger(line) || line < 1) return undefined;
      rows.push({ line, kind: "match", content: matched[2] ?? "" });
      continue;
    }
    if (!context) return undefined;
    const surrounding = SEARCH_STDOUT_CONTEXT_LINE.exec(text);
    if (surrounding === null) return undefined;
    const line = Number(surrounding[1]);
    if (!Number.isSafeInteger(line) || line < 1) return undefined;
    rows.push({ line, kind: "context", content: surrounding[2] ?? "" });
  }
  return rows.length === 0 ? undefined : rows;
}

/**
 * (docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md D3 — the search's own prediction half of D1) a CONTEXT row is witnessable only when
 * some match could have printed it: it must lie inside that match's window, and it must not BE a match
 * line (grep prints a matched line as a match row, never as context). A match row is witnessed by its
 * own byte equality, so it needs no window. A row that fails this is not this command's output.
 */
function contextRowIsWitnessable(
  row: SearchStdoutRow,
  matchLines: ReadonlySet<number>,
  window: BashSearchContext,
): boolean {
  if (row.kind === "match") return true;
  if (matchLines.has(row.line)) return false;
  for (const matchLine of matchLines) {
    if (row.line >= matchLine - window.before && row.line <= matchLine + window.after) return true;
  }
  return false;
}

/**
 * (docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md D3) the row-budget and prediction gates of one search, all BEFORE the first lease.
 * Two INDEPENDENT caps: `SEARCH_MAX_MATCHES` still bounds the pattern hits — the bytes-cost argument
 * behind it is about matches — while `SEARCH_MAX_TOTAL_ROWS` bounds match+context rows, which one
 * `-C N` window inflates far past the match count. Both are all-or-nothing: over either one the whole
 * command passes through raw, because a truncated window names lines bash never printed. With a window
 * requested, every context row must also be witnessable (see `contextRowIsWitnessable`).
 *
 * Returns the MATCH line set the seam reuses for the header counts, or `undefined` to pass through.
 */
export function searchRowsWithinBudget(
  rows: readonly SearchStdoutRow[],
  window: BashSearchContext | undefined,
): ReadonlySet<number> | undefined {
  const matchLines = new Set<number>();
  for (const row of rows) if (row.kind === "match") matchLines.add(row.line);
  if (matchLines.size > SEARCH_MAX_MATCHES) return undefined;
  if (rows.length > SEARCH_MAX_TOTAL_ROWS) return undefined;
  if (window !== undefined) {
    for (const row of rows) {
      if (!contextRowIsWitnessable(row, matchLines, window)) return undefined;
    }
  }
  return matchLines;
}

export function applySliceToServedRows(rows: ServedRow[], ops: SliceOp[]): ServedRow[] {
  let shown = rows;
  for (const op of ops) {
    switch (op.kind) {
      case "first":
        shown = shown.slice(0, Math.max(0, op.n));
        break;
      case "last":
        shown = op.n <= 0 ? [] : shown.slice(Math.max(0, shown.length - op.n));
        break;
      case "from":
        shown = shown.slice(Math.max(0, op.n - 1));
        break;
      case "dropLast":
        shown = shown.slice(0, Math.max(0, shown.length - op.n));
        break;
      case "range":
        shown = shown.slice(Math.max(0, op.from - 1), Math.max(0, op.to));
        break;
      default:
        return assertNever(op);
    }
  }
  return shown;
}
