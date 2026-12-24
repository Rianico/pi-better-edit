import type { LineEnding, LineEndingCounts } from "../edit-diff.js";

export interface NormText {
  absolutePath: string;
  normalized: string;
  /** `splitLines(normalized).length` from the decode pass; present even when `lines` is omitted. */
  lineCount?: number;
  /** Normalized lines produced by the same decode pass as `normalized` (absent on legacy mocks). */
  lines?: string[];
  bom: string;
  originalEnding: LineEnding;
  hadUtf8DecodeErrors: boolean;
  /**
   * Terminator counts over the RAW bytes (BOM stripped), so an `AUTO` EOL decision takes the
   * dominant kind from the decode that produced `normalized` instead of re-decoding the file.
   */
  endingCounts: LineEndingCounts;
}

export interface NormFile extends NormText {
  fileHashes: string[];
  /**
   * Anchors the checksum-miss alignment retired (lines the latest lineage held, this content does not).
   * Absent when the alignment ran and retired nothing, or did not run at all — the caller persists these
   * as session tombstones.
   */
  retiredHashes?: string[];
}
