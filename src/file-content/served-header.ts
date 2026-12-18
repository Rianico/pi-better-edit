import { formatSize } from "@earendil-works/pi-coding-agent";

/** The lines a page rendered, 1-based and inclusive. */
interface RenderedRange {
  readonly startLine: number;
  readonly endLine: number;
}

/** A page's mode marker, leading the body before the count. */
type PageModeMarker = "verbatim" | "outline";
/** One page's identity: what was shown, of which file, and why the page stopped (#414). */
export interface PageHeader {
  /** Which seam produced the page (`Auto-read`, `Bash view`); absent for a plain read. */
  readonly label?: string;
  /** The file as the caller named it. */
  readonly file: string;
  /** The file's total visible line count — never the requested count. */
  readonly totalLines: number;
  /**
   * The lines this page actually rendered, absent when it showed none (empty file, beyond EOF, a page
   * of only warnings). A range covering the whole file is dropped as well: the count already states
   * it, and a whole-file page is the only thing a bare count can mean.
   */
  readonly shownRange?: RenderedRange;
  /** The leading mode marker: `verbatim` serves no anchors; `outline` serves declaration rows. */
  readonly mode?: PageModeMarker;
  /** The byte budget a page stopped at, set only when truncation cut by bytes. */
  readonly stoppedAtBytes?: number;
  /**
   * A finished clause appended inside the bracket, absent when the page has none. The formatter
   * places it verbatim: it never learns what a clause describes (the selection-range note owns it).
   */
  readonly clause?: string;
}

/** One line notation shared by the page, section, and outline headers: `LX` or `LX-Y`. */
function lineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`;
}

function stopSuffix(stoppedAtBytes: number | undefined): string {
  return stoppedAtBytes === undefined ? "" : `; stopped at ${formatSize(stoppedAtBytes)}`;
}

function rangeOf(shown: RenderedRange | undefined, totalLines: number): string {
  if (shown === undefined || (shown.startLine === 1 && shown.endLine === totalLines)) {
    return `${totalLines} lines`;
  }
  return `${lineRange(shown.startLine, shown.endLine)} of ${totalLines}`;
}

/**
 * The page header: `[file (40 lines)]`, `[file (L1-5 of 40)]`, with an optional leading `verbatim` /
 * `outline` mode marker and `stopped at` suffix — and, for the bash seams, a `Auto-read: ` /
 * `Bash view: ` label inside the bracket so the page and its provenance are one line.
 */
export function formatPageHeader(parts: PageHeader): string {
  const count = rangeOf(parts.shownRange, parts.totalLines);
  const body = parts.mode === undefined ? count : `${parts.mode}, ${count}`;
  const label = parts.label === undefined ? "" : `${parts.label}: `;
  const clause = parts.clause ?? "";
  return `[${label}${parts.file} (${body}${stopSuffix(parts.stoppedAtBytes)}${clause})]`;
}

/**
 * A multi-window page's section header: `[L2-3]` or `[L2-3 · clause]`. The page header already
 * states the file's total, so a section names only its own range and description; a point range
 * collapses to `LX`, and the clause's page-header `; ` lead becomes the section's `· ` separator.
 */
export function formatSectionHeader(
  startLine: number,
  endLine: number,
  stoppedAtBytes?: number,
  clause?: string,
): string {
  const range = lineRange(startLine, endLine);
  const descriptions: string[] = [];
  if (stoppedAtBytes !== undefined) descriptions.push(`stopped at ${formatSize(stoppedAtBytes)}`);
  if (clause !== undefined && clause !== "") descriptions.push(clause.replace(/^;\s*/, ""));
  return descriptions.length === 0 ? `[${range}]` : `[${range} · ${descriptions.join("; ")}]`;
}

/** A non-trivial outline fold gap renders as one separator line. */
export function formatOutlineFoldMarker(foldedLines: number): string | undefined {
  return foldedLines >= 2 ? `[… ${foldedLines} lines folded]` : undefined;
}
