/**
 * Immutable content-version aggregate: normalized lines, anchors, line ids, lazy digest and
 * position views, plus the used-anchor bits and allocation state a span-local splice clones.
 */
import { DomainError } from "../domain-errors.js";
import { snapshotHashFor } from "../snapshot-store";
import { splitLines } from "../utils.js";
import { isAnchorSpelling } from "./alphabet.js";
import { SNAPSHOT_LINEAGE_BYTES_PER_LINE, type LoadedSnapshotView } from "../snapshot-lineage.js";
import {
  HASH_PROBE_STRIDE,
  type AnchorUsedBits,
  allocateAnchorBit,
  canonDigestU32,
  cloneAnchorUsedBits,
  fileBaseIndex,
  fillLineDigests,
  markAnchorUsedBit,
  newSparseAnchorUsedBits,
  lineDigestsU32,
  rawDigestU32,
} from "./hash-identity.js";

export interface LineSpliceSpan {
  /** 1-based first replaced line; `startLine > endLine` is a zero-width insertion at `startLine`. */
  startLine: number;
  endLine: number;
  lines: readonly string[];
}

export interface LineTableInit {
  content: string;
  lines: readonly string[];
  anchors: readonly string[];
  lineIds?: readonly (number | null)[];
  blockedHashes?: Iterable<string>;
  usedBits?: AnchorUsedBits;
  usedMaxIndex?: number;
  snapshotHash?: string;
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
  /** Packed 16-byte lineage records for `lines` (#453 round-2), copied on seed; dropped unless exactly `lines.length * 16` bytes. */
  lineageBytes?: Uint8Array;
  lineStarts?: readonly number[];
}

function orderedSplices(spans: readonly LineSpliceSpan[]): LineSpliceSpan[] {
  return spans.length <= 1 ? [...spans] : [...spans].sort((a, b) => b.startLine - a.startLine);
}

function spliceArray<T>(items: readonly T[], span: LineSpliceSpan, inserted: readonly T[]): T[] {
  const start = Math.max(0, span.startLine - 1);
  const replaced = span.startLine <= span.endLine ? span.endLine - span.startLine + 1 : 0;
  return [...items.slice(0, start), ...inserted, ...items.slice(start + replaced)];
}

export function applyLineSplices(
  lines: readonly string[],
  spans: readonly LineSpliceSpan[],
): string[] {
  let out = lines as string[];
  for (const span of orderedSplices(spans)) {
    out = spliceArray(out, span, span.lines);
  }
  return out;
}

function computeLineStarts(lines: readonly string[]): number[] {
  const starts = Array.from<number>({ length: lines.length });
  let offset = 0;
  for (let index = 0; index < lines.length; index++) {
    starts[index] = offset;
    offset += lines[index]!.length + 1;
  }
  return starts;
}

const LINEAGE_NO_RAW_BIT = 0x80;

/**
 * Pack one 16-byte record per line from already-decoded columns (#453 round-2). Returns
 * `undefined` — never a falsely-valid buffer — when lengths misalign, any `lineId` is
 * null/unallocated or out of uint32 range, or any anchor is not a production spelling.
 * A `null` raw hash packs the legacy no-raw flag bit with a zeroed raw word.
 */
function packLineageBytes(
  anchors: readonly string[],
  lineIds: readonly (number | null)[],
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null>,
): Uint8Array | undefined {
  const count = anchors.length;
  if (lineIds.length !== count || canonHashes.length !== count || rawHashes.length !== count) {
    return undefined;
  }
  const bytes = new Uint8Array(count * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < count; index++) {
    const anchor = anchors[index]!;
    const lineId = lineIds[index];
    if (
      lineId === null ||
      lineId === undefined ||
      !Number.isInteger(lineId) ||
      lineId < 0 ||
      lineId > 0xffff_ffff ||
      !isAnchorSpelling(anchor)
    ) {
      return undefined;
    }
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    const rawHash = rawHashes[index]!;
    view.setUint32(offset, lineId, true);
    view.setUint32(offset + 4, canonHashes[index]! >>> 0, true);
    view.setUint32(offset + 8, rawHash === null ? 0 : rawHash >>> 0, true);
    view.setUint32(
      offset + 12,
      anchor.charCodeAt(0) |
        (rawHash === null ? LINEAGE_NO_RAW_BIT : 0) |
        (anchor.charCodeAt(1) << 8) |
        (anchor.charCodeAt(2) << 16) |
        (anchor.charCodeAt(3) << 24),
      true,
    );
  }
  return bytes;
}

export class LineTable {
  readonly content: string;
  readonly lines: string[];
  readonly anchors: string[];
  readonly lineIds: (number | null)[];
  private usedBits: AnchorUsedBits | undefined;
  private usedMaxIndex = -1;
  private blockedSeed: readonly string[];
  private canonCache: Uint32Array | undefined;
  private rawCache: Uint32Array | undefined;
  private lineageCache: Uint8Array | undefined;
  private startsCache: readonly number[] | undefined;
  private snapshotHashCache: string | undefined;

  private constructor(init: LineTableInit, owned: boolean) {
    if (init.lineIds !== undefined && init.lineIds.length !== init.lines.length) {
      throw new DomainError("E_INTERNAL_INVARIANT", {
        message:
          `LineTable carries ${init.lineIds.length} lineIds for ${init.lines.length} lines; ` +
          "identity arrays must align one-per-line or be omitted (right-length nulls for unallocated).",
      });
    }
    this.content = init.content;
    this.lines = owned ? (init.lines as string[]) : [...init.lines];
    this.anchors = owned ? (init.anchors as string[]) : [...init.anchors];
    this.lineIds =
      init.lineIds === undefined
        ? Array.from<number | null>({ length: init.lines.length }).fill(null)
        : owned
          ? (init.lineIds as (number | null)[])
          : [...init.lineIds];
    this.blockedSeed = init.blockedHashes === undefined ? [] : [...init.blockedHashes];
    this.usedBits = init.usedBits;
    this.usedMaxIndex = init.usedMaxIndex ?? -1;
    this.canonCache =
      init.canonHashes !== undefined && init.canonHashes.length === init.lines.length
        ? Uint32Array.from(init.canonHashes)
        : undefined;
    this.rawCache =
      init.rawHashes !== undefined && init.rawHashes.length === init.lines.length
        ? Uint32Array.from(init.rawHashes)
        : undefined;
    this.lineageCache =
      init.lineageBytes !== undefined &&
      init.lineageBytes.length === init.lines.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE
        ? Uint8Array.from(init.lineageBytes)
        : undefined;
    this.startsCache = init.lineStarts;
    this.snapshotHashCache = init.snapshotHash;
  }

  private static fromOwned(init: LineTableInit): LineTable {
    return new LineTable(init, true);
  }

  static fromLines(init: LineTableInit): LineTable {
    return new LineTable(init, false);
  }

  static fromContent(
    content: string,
    anchors: readonly string[],
    lineIds?: readonly (number | null)[],
    blockedHashes?: Iterable<string>,
  ): LineTable {
    return LineTable.fromOwned({
      content,
      lines: splitLines(content),
      anchors: [...anchors],
      ...(lineIds !== undefined ? { lineIds: [...lineIds] } : {}),
      ...(blockedHashes !== undefined ? { blockedHashes } : {}),
    });
  }

  /**
   * Materialize packed lineage bytes from a loaded view's PUBLIC accessors (#453 round-2): the
   * table copies the decoded columns into its own buffer record-by-record, so no backing-buffer
   * reference crosses the seam. `undefined` when any record fails validation (unallocated id,
   * misaligned columns, non-anchor spelling) — never a falsely-valid packing.
   */
  static lineageBytesFromView(view: LoadedSnapshotView): Uint8Array | undefined {
    const count = view.lineCount;
    const anchors = Array.from({ length: count }, (_, index) => view.anchorAt(index));
    const lineIds = Array.from({ length: count }, (_, index) => view.lineIdAt(index));
    const canonHashes = Uint32Array.from({ length: count }, (_, index) => view.canonHashAt(index));
    const rawHashes = Array.from({ length: count }, (_, index) => view.rawHashAt(index));
    return packLineageBytes(anchors, lineIds, canonHashes, rawHashes);
  }

  /**
   * The validated packed lineage records for this table (#453 round-2): a copy, and only when
   * the carried bytes align with the lines, every line holds an allocated `line_id`, and every
   * anchor is a production spelling. Inserted/unallocated lines (placeholder ids in spliced
   * bytes) therefore yield `undefined`, never zero-packed-as-valid bytes.
   */
  lineageBytes(): Uint8Array | undefined {
    const cache = this.lineageCache;
    if (
      cache === undefined ||
      cache.length !== this.lines.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE
    ) {
      return undefined;
    }
    if (this.lineIds.length !== this.lines.length) return undefined;
    for (let index = 0; index < this.lines.length; index++) {
      const lineId = this.lineIds[index];
      if (
        lineId === null ||
        lineId === undefined ||
        !Number.isInteger(lineId) ||
        lineId < 0 ||
        lineId > 0xffff_ffff ||
        !isAnchorSpelling(this.anchors[index]!)
      ) {
        return undefined;
      }
    }
    return Uint8Array.from(cache);
  }

  private ensureUsedBits(): void {
    if (this.usedBits !== undefined) return;
    const bits = newSparseAnchorUsedBits();
    let maxIndex = -1;
    for (const anchor of this.anchors) {
      const index = markAnchorUsedBit(bits, anchor);
      if (index > maxIndex) maxIndex = index;
    }
    for (const hash of this.blockedSeed) {
      const index = markAnchorUsedBit(bits, hash);
      if (index > maxIndex) maxIndex = index;
    }
    this.usedBits = bits;
    this.usedMaxIndex = maxIndex;
  }

  canonHashes(): Uint32Array {
    if (this.canonCache === undefined) {
      const out = new Uint32Array(this.lines.length);
      for (let index = 0; index < this.lines.length; index++) {
        out[index] = canonDigestU32(this.lines[index]!);
      }
      this.canonCache = out;
    }
    return Uint32Array.from(this.canonCache);
  }

  rawHashes(): Uint32Array {
    if (this.rawCache === undefined) {
      const out = new Uint32Array(this.lines.length);
      for (let index = 0; index < this.lines.length; index++) {
        out[index] = rawDigestU32(this.lines[index]!);
      }
      this.rawCache = out;
    }
    return Uint32Array.from(this.rawCache);
  }

  digests(): { canonHashes: Uint32Array; rawHashes: Uint32Array } {
    if (this.canonCache !== undefined && this.rawCache !== undefined) {
      return {
        canonHashes: Uint32Array.from(this.canonCache),
        rawHashes: Uint32Array.from(this.rawCache),
      };
    }
    if (this.canonCache === undefined && this.rawCache === undefined) {
      const canonHashes = new Uint32Array(this.lines.length);
      const rawHashes = new Uint32Array(this.lines.length);
      fillLineDigests(this.lines, canonHashes, rawHashes);
      this.canonCache = canonHashes;
      this.rawCache = rawHashes;
    } else if (this.canonCache === undefined) {
      this.canonCache = Uint32Array.from(this.lines, (line) => canonDigestU32(line));
    } else {
      this.rawCache = Uint32Array.from(this.lines, (line) => rawDigestU32(line));
    }
    return {
      canonHashes: Uint32Array.from(this.canonCache!),
      rawHashes: Uint32Array.from(this.rawCache!),
    };
  }

  lineStarts(): readonly number[] {
    this.startsCache ??= computeLineStarts(this.lines);
    return this.startsCache;
  }

  snapshotHash(): string {
    this.snapshotHashCache ??= snapshotHashFor(this.content);
    return this.snapshotHashCache;
  }

  /**
   * A new table with the same content and cached views and the supplied identity arrays. The blocked
   * seed always carries over; the used-anchor bits/watermark carry over only when the anchors are
   * unchanged. Constraint: when anchors change, `usedBits` and `usedMaxIndex` are intentionally
   * dropped — the new anchors are unmarked, so callers must re-mark/re-derive them before any
   * allocation or exhaustion check that depends on used-anchor accounting; carrying stale bits
   * would silently skip fresh allocations or report a false full hash space.
   */
  withIdentity(anchors: readonly string[], lineIds: readonly (number | null)[]): LineTable {
    const anchorsUnchanged =
      anchors.length === this.anchors.length &&
      anchors.every((anchor, index) => anchor === this.anchors[index]);
    const carriedBits = anchorsUnchanged ? this.usedBits : undefined;
    const idsUnchanged =
      lineIds.length === this.lineIds.length &&
      lineIds.every((lineId, index) => lineId === this.lineIds[index]);
    const carriedLineage =
      anchorsUnchanged && idsUnchanged && this.lineageCache !== undefined
        ? Uint8Array.from(this.lineageCache)
        : this.canonCache !== undefined && this.rawCache !== undefined
          ? packLineageBytes(anchors, lineIds, this.canonCache, this.rawCache)
          : undefined;
    return LineTable.fromOwned({
      content: this.content,
      lines: this.lines,
      anchors: [...anchors],
      lineIds: [...lineIds],
      ...(this.blockedSeed.length > 0 ? { blockedHashes: this.blockedSeed } : {}),
      ...(carriedBits !== undefined
        ? { usedBits: carriedBits, usedMaxIndex: this.usedMaxIndex }
        : {}),
      ...(carriedBits === undefined && anchorsUnchanged && this.usedMaxIndex >= 0
        ? { usedMaxIndex: this.usedMaxIndex }
        : {}),
      ...(this.snapshotHashCache !== undefined ? { snapshotHash: this.snapshotHashCache } : {}),
      ...(this.canonCache !== undefined ? { canonHashes: this.canonCache } : {}),
      ...(this.rawCache !== undefined ? { rawHashes: this.rawCache } : {}),
      ...(this.startsCache !== undefined ? { lineStarts: this.startsCache } : {}),
      ...(carriedLineage !== undefined ? { lineageBytes: carriedLineage } : {}),
    });
  }

  splice(input: {
    content: string;
    spans: readonly LineSpliceSpan[];
    lines?: readonly string[];
    pathSeed: number;
    removedHashes?: Iterable<string>;
    blockedHashes?: Iterable<string>;
  }): LineTable {
    const ordered = orderedSplices(input.spans);
    const resultLines =
      input.lines === undefined ? applyLineSplices(this.lines, input.spans) : [...input.lines];
    const anchors = this.anchors.slice() as (string | null)[];
    const lineIds = this.lineIds.slice() as (number | null)[];
    for (const span of ordered) {
      const start = Math.max(0, span.startLine - 1);
      const replaced = span.startLine <= span.endLine ? span.endLine - span.startLine + 1 : 0;
      anchors.splice(start, replaced, ...Array<string | null>(span.lines.length).fill(null));
      lineIds.splice(start, replaced, ...Array<number | null>(span.lines.length).fill(null));
    }
    if (anchors.length !== resultLines.length) {
      throw new DomainError("E_INTERNAL_INVARIANT", {
        message: `LineTable splice produced ${anchors.length} anchors for ${resultLines.length} lines.`,
      });
    }
    this.ensureUsedBits();
    const used = cloneAnchorUsedBits(this.usedBits!);
    let maxIndex = this.usedMaxIndex;
    const mark = (hash: string): void => {
      const index = markAnchorUsedBit(used, hash);
      if (index > maxIndex) maxIndex = index;
    };
    if (input.removedHashes !== undefined) for (const hash of input.removedHashes) mark(hash);
    if (input.blockedHashes !== undefined) for (const hash of input.blockedHashes) mark(hash);
    const hint = { value: maxIndex >= 0 ? maxIndex + HASH_PROBE_STRIDE : 0 };
    for (let index = 0; index < anchors.length; index++) {
      if (anchors[index] !== null) continue;
      const line = resultLines[index];
      if (line === undefined) {
        throw new DomainError("E_INTERNAL_INVARIANT", {
          message: `LineTable splice has no result line at position ${index + 1}.`,
        });
      }
      const allocated = allocateAnchorBit(used, fileBaseIndex(line, input.pathSeed), hint);
      anchors[index] = allocated.anchor;
      if (allocated.index > maxIndex) maxIndex = allocated.index;
    }
    const ascending = [...ordered].reverse();
    const spliceDigestPair = (): {
      canonHashes: Uint32Array | undefined;
      rawHashes: Uint32Array | undefined;
    } => {
      const wantCanon =
        this.canonCache !== undefined && this.canonCache.length === this.lines.length;
      const wantRaw = this.rawCache !== undefined && this.rawCache.length === this.lines.length;
      if (!wantCanon && !wantRaw) return { canonHashes: undefined, rawHashes: undefined };
      const canonOut = wantCanon ? new Uint32Array(resultLines.length) : undefined;
      const rawOut = wantRaw ? new Uint32Array(resultLines.length) : undefined;
      let src = 0;
      let dst = 0;
      const copyRun = (end: number): void => {
        if (canonOut !== undefined) canonOut.set(this.canonCache!.subarray(src, end), dst);
        if (rawOut !== undefined) rawOut.set(this.rawCache!.subarray(src, end), dst);
        dst += end - src;
        src = end;
      };
      for (const span of ascending) {
        const start = Math.min(this.lines.length, Math.max(0, span.startLine - 1));
        const replaced =
          span.startLine <= span.endLine
            ? Math.min(this.lines.length - start, span.endLine - span.startLine + 1)
            : 0;
        copyRun(start);
        for (const line of span.lines) {
          if (canonOut !== undefined && rawOut !== undefined) {
            const fused = lineDigestsU32(line);
            canonOut[dst] = fused.canonHash;
            rawOut[dst] = fused.rawHash;
          } else if (canonOut !== undefined) {
            canonOut[dst] = canonDigestU32(line);
          } else {
            rawOut![dst] = rawDigestU32(line);
          }
          dst++;
        }
        src += replaced;
      }
      copyRun(this.lines.length);
      return { canonHashes: canonOut, rawHashes: rawOut };
    };
    const { canonHashes, rawHashes } = spliceDigestPair();
    const splicedLineage = ((): Uint8Array | undefined => {
      if (this.lineageCache === undefined) return undefined;
      const source = this.lineageCache;
      const out = new Uint8Array(resultLines.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      let srcLine = 0;
      let dstLine = 0;
      const copyRunBytes = (endLine: number): void => {
        out.set(
          source.subarray(
            srcLine * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
            endLine * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
          ),
          dstLine * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
        );
        dstLine += endLine - srcLine;
        srcLine = endLine;
      };
      for (const span of ascending) {
        const start = Math.min(this.lines.length, Math.max(0, span.startLine - 1));
        const replaced =
          span.startLine <= span.endLine
            ? Math.min(this.lines.length - start, span.endLine - span.startLine + 1)
            : 0;
        copyRunBytes(start);
        for (const line of span.lines) {
          const fused =
            canonHashes !== undefined && rawHashes !== undefined
              ? { canonHash: canonHashes[dstLine]!, rawHash: rawHashes[dstLine]! }
              : lineDigestsU32(line);
          const anchor = anchors[dstLine]!;
          const offset = dstLine * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
          view.setUint32(offset, 0, true);
          view.setUint32(offset + 4, fused.canonHash >>> 0, true);
          view.setUint32(offset + 8, fused.rawHash >>> 0, true);
          view.setUint32(
            offset + 12,
            anchor.charCodeAt(0) |
              (anchor.charCodeAt(1) << 8) |
              (anchor.charCodeAt(2) << 16) |
              (anchor.charCodeAt(3) << 24),
            true,
          );
          dstLine++;
        }
        srcLine += replaced;
      }
      copyRunBytes(this.lines.length);
      return out;
    })();
    return LineTable.fromOwned({
      content: input.content,
      lines: resultLines,
      anchors: anchors as string[],
      lineIds,
      ...(this.blockedSeed.length > 0 ? { blockedHashes: this.blockedSeed } : {}),
      usedBits: used,
      usedMaxIndex: maxIndex,
      ...(canonHashes !== undefined ? { canonHashes } : {}),
      ...(rawHashes !== undefined ? { rawHashes } : {}),
      ...(splicedLineage !== undefined ? { lineageBytes: splicedLineage } : {}),
    });
  }
}
