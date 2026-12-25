import type { LineEnding, LineEndingCounts } from "../edit-diff.js";

import type { LoadedSnapshotView } from "../snapshot-lineage.js";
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
  /** Precomputed cache key for `normalized` (#453): computed once at load, threaded to every later seam. */
  snapshotHash?: string;
  /** Byte-backed committed lineage view on a cache hit (#453); absent on a fresh allocation. */
  snapshotView?: LoadedSnapshotView;
  /** Single-pass digests decoded from `snapshotView`/alignment (#453). */
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
  /** Aligned/cache-hit line identities in line order from the one hashesFor pass (#453 round-1 M2); `null` = unpaired/fresh. Present even when `persist:false`. */
  lineIds?: (number | null)[];
}
