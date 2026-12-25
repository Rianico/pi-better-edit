/**
 * Immutable content-version aggregate: normalized lines, anchors, line ids, lazy digest and
 * position views, plus the used-anchor bits and allocation state a span-local splice clones.
 */
import { DomainError } from "../domain-errors.js";
import { snapshotHashFor } from "../snapshot-store";
import { splitLines } from "../utils.js";
import {
  HASH_PROBE_STRIDE,
  type AnchorUsedBits,
  allocateAnchorBit,
  canonDigestU32,
  cloneAnchorUsedBits,
  fileBaseIndex,
  fillLineDigests,
  markAnchorUsedBit,
  newAnchorUsedBits,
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
  lineStarts?: readonly number[];
  /** Trusted internal packed lineage bytes (16/line) from a `LoadedSnapshotView` (#453); never mutated in place. */
  lineageBytes?: Uint8Array;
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
  private startsCache: readonly number[] | undefined;
  private snapshotHashCache: string | undefined;
  private lineageCache: Uint8Array | undefined;

  private constructor(init: LineTableInit, owned: boolean) {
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
        ? init.canonHashes
        : undefined;
    this.rawCache =
      init.rawHashes !== undefined && init.rawHashes.length === init.lines.length
        ? init.rawHashes
        : undefined;
    this.startsCache = init.lineStarts;
    this.snapshotHashCache = init.snapshotHash;
    this.lineageCache =
      init.lineageBytes !== undefined && init.lineageBytes.byteLength === init.lines.length * 16
        ? init.lineageBytes
        : undefined;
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

  private ensureUsedBits(): void {
    if (this.usedBits !== undefined) return;
    const bits = newAnchorUsedBits(this.anchors.length + this.blockedSeed.length);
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
    return this.canonCache;
  }

  rawHashes(): Uint32Array {
    if (this.rawCache === undefined) {
      const out = new Uint32Array(this.lines.length);
      for (let index = 0; index < this.lines.length; index++) {
        out[index] = rawDigestU32(this.lines[index]!);
      }
      this.rawCache = out;
    }
    return this.rawCache;
  }

  digests(): { canonHashes: Uint32Array; rawHashes: Uint32Array } {
    if (this.canonCache !== undefined && this.rawCache !== undefined) {
      return { canonHashes: this.canonCache, rawHashes: this.rawCache };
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
    return { canonHashes: this.canonCache!, rawHashes: this.rawCache! };
  }

  lineStarts(): readonly number[] {
    this.startsCache ??= computeLineStarts(this.lines);
    return this.startsCache;
  }

  snapshotHash(): string {
    this.snapshotHashCache ??= snapshotHashFor(this.content);
    return this.snapshotHashCache;
  }

  /** Slice copy of the carried packed lineage bytes, or `undefined` when none seed this table (#453). */
  lineageBytes(): Uint8Array | undefined {
    return this.lineageCache?.slice();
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
    let patchedLineage: Uint8Array | undefined;
    if (this.lineageCache !== undefined && anchors.length === this.lines.length) {
      patchedLineage = this.lineageCache.slice();
      const view = new DataView(
        patchedLineage.buffer,
        patchedLineage.byteOffset,
        patchedLineage.byteLength,
      );
      for (let index = 0; index < anchors.length; index++) {
        const offset = index * 16;
        const id = lineIds[index];
        if (typeof id === "number") view.setUint32(offset, id >>> 0, true);
        const anchor = anchors[index]!;
        if (anchor.length === 4) {
          patchedLineage[offset + 12] =
            (patchedLineage[offset + 12]! & 0x80) | anchor.charCodeAt(0);
          patchedLineage[offset + 13] = anchor.charCodeAt(1);
          patchedLineage[offset + 14] = anchor.charCodeAt(2);
          patchedLineage[offset + 15] = anchor.charCodeAt(3);
        }
      }
    }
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
      ...(patchedLineage !== undefined ? { lineageBytes: patchedLineage } : {}),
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
    const spliceDigests = (
      old: Uint32Array | undefined,
      digestOf: (line: string) => number,
    ): Uint32Array | undefined => {
      if (old === undefined || old.length !== this.lines.length) return undefined;
      const out = new Uint32Array(resultLines.length);
      let src = 0;
      let dst = 0;
      for (const span of ascending) {
        const start = Math.min(old.length, Math.max(0, span.startLine - 1));
        const replaced =
          span.startLine <= span.endLine
            ? Math.min(old.length - start, span.endLine - span.startLine + 1)
            : 0;
        out.set(old.subarray(src, start), dst);
        dst += start - src;
        src = start;
        for (const line of span.lines) out[dst++] = digestOf(line);
        src += replaced;
      }
      out.set(old.subarray(src), dst);
      return out;
    };
    const canonHashes = spliceDigests(this.canonCache, canonDigestU32);
    const rawHashes = spliceDigests(this.rawCache, rawDigestU32);
    let lineageBytes: Uint8Array | undefined;
    if (this.lineageCache !== undefined && canonHashes !== undefined && rawHashes !== undefined) {
      lineageBytes = new Uint8Array(resultLines.length * 16);
      const view = new DataView(
        lineageBytes.buffer,
        lineageBytes.byteOffset,
        lineageBytes.byteLength,
      );
      let src = 0;
      let dst = 0;
      for (const span of ascending) {
        const start = Math.min(this.lines.length, Math.max(0, span.startLine - 1));
        const replaced =
          span.startLine <= span.endLine
            ? Math.min(this.lines.length - start, span.endLine - span.startLine + 1)
            : 0;
        lineageBytes.set(this.lineageCache.subarray(src * 16, start * 16), dst * 16);
        dst += start - src;
        src = start;
        for (let inserted = 0; inserted < span.lines.length; inserted++) {
          const offset = dst * 16;
          const anchor = anchors[dst]!;
          view.setUint32(offset, (lineIds[dst] ?? 0) >>> 0, true);
          view.setUint32(offset + 4, canonHashes[dst]!, true);
          view.setUint32(offset + 8, rawHashes[dst]!, true);
          view.setUint32(
            offset + 12,
            (anchor.charCodeAt(0) |
              (anchor.charCodeAt(1) << 8) |
              (anchor.charCodeAt(2) << 16) |
              (anchor.charCodeAt(3) << 24)) >>>
              0,
            true,
          );
          dst++;
        }
        src += replaced;
      }
      lineageBytes.set(this.lineageCache.subarray(src * 16), dst * 16);
    }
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
      ...(lineageBytes !== undefined ? { lineageBytes } : {}),
    });
  }
}
