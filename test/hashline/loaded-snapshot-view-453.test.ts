/**
 * #453 round-3: LoadedSnapshotView immutability/lazy decode, row-bound view provenance,
 * LineTable splice-carried digests (no lineage-bytes API), sparse used-anchor accounting at
 * the byte crossover, content-verified precomputed-hash threading, digest provenance copies,
 * and the observable retired-lease upsert skip (corrupt blob left unrepaired only on skip).
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import * as hasher from "../../src/hashline/hasher.js";

vi.mock("../../src/hashline/hasher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/hashline/hasher.js")>();
  const calls: string[] = [];
  const xxh32Calls: string[] = [];
  return {
    ...actual,
    __checksumCalls: calls,
    __xxh32Calls: xxh32Calls,
    contentChecksum: (content: string): string => {
      calls.push(content);
      return actual.contentChecksum(content);
    },
    xxh32: (line: string, seed?: number): number => {
      xxh32Calls.push(line);
      return actual.xxh32(line, seed);
    },
  };
});

import { ALPHA } from "../../src/hashline/alphabet.js";
import {
  BITSET_MIN_EXPECTED_USED,
  HASH_SPACE,
  SPARSE_INDEX_EMPTY,
  SPARSE_TABLE_MAX_SLOTS,
  SPARSE_USED_THRESHOLD,
  canonicalAnchorPath,
  allocateAnchorBit,
  cloneAnchorUsedBits,
  markAnchorUsedBit,
  newAnchorUsedBits,
  newDenseAnchorUsedBits,
  newSparseAnchorUsedBits,
  type SparseUsedIndexSet,
} from "../../src/hashline/anchor-allocator.js";
import {
  canonDigestU32,
  isBrandedLineDigests,
  rawDigestU32,
} from "../../src/hashline/canon-epoch.js";
import { hashesFor, hashesForDetailed } from "../../src/hashline/anchor-allocator.js";
import { xxh32 } from "../../src/hashline/hasher.js";
import { LineTable } from "../../src/hashline/line-table.js";
import {
  encodeSnapshotLineageColumns,
  loadedSnapshotViewFromBlob,
  rowBoundLoadedViewMeta,
  makeLoadedSnapshotViewFromRow,
  snapshotLineageAnchorsMatch,
  parseChunkManifest,
  type LoadedSnapshotView,
} from "../../src/snapshot-lineage.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import {
  getSnapshot,
  getSnapshotView,
  lineIdsByLine,
  positionsByIdentity,
  snapshotHashFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { snapshotIOFor, type HashSnapshotIO } from "../../src/snapshot-store";
import { TurnFileState } from "../../src/mutation-engine/turn-state.js";
import { readNormFile } from "../../src/file-content/loader.js";
import { getWritableTempRoot } from "../support/fixtures.js";
import { snapshotLineageBlob } from "../support/lineage-fixture";

const checksumCalls = (hasher as unknown as { __checksumCalls: string[] }).__checksumCalls;
const xxh32Calls = (hasher as unknown as { __xxh32Calls: string[] }).__xxh32Calls;

function anchorAt(index: number): string {
  const base = ALPHA.length;
  let rest = index;
  const chars: string[] = [];
  for (let position = 0; position < 4; position++) {
    chars.push(ALPHA[rest % base]!);
    rest = Math.floor(rest / base);
  }
  return chars.reverse().join("");
}

beforeAll(async () => {
  await hasher.initHasher();
});

describe("LoadedSnapshotView (#453)", () => {
  it("decodes lazily, slices bytes on access, and rejects external mutation", () => {
    const anchors = [anchorAt(500), anchorAt(501)];
    const lineIds = Uint32Array.from([11, 12]);
    const canon = Uint32Array.from([canonDigestU32("alpha"), canonDigestU32("beta")]);
    const raw = Uint32Array.from([rawDigestU32("alpha"), rawDigestU32("beta")]);
    const bytes = encodeSnapshotLineageColumns(anchors, lineIds, canon, raw);
    const view = loadedSnapshotViewFromBlob(bytes, 2, { snapshotId: 9, snapshotHash: "4:2:abc" });
    expect(view).not.toBeNull();
    expect(Object.isFrozen(view)).toBe(true);
    expect(view!.anchorAt(1)).toBe(anchors[1]);
    expect(view!.lineIdAt(0)).toBe(11);
    expect(view!.canonHashAt(1)).toBe(canon[1]);
    expect(view!.rawHashAt(0)).toBe(raw[0]);
    expect(view!.anchors()).toEqual(anchors);
    expect(Array.from(view!.lineIds())).toEqual([11, 12]);
    expect(view!.digests().canonHashes).toEqual(canon);
    expect(view!.digests().rawHashes).toEqual(raw);

    const escaped = view!.bytes;
    escaped[0] = 0xff;
    expect(view!.lineIdAt(0)).toBe(11);
    expect(() => view!.anchorAt(2)).toThrow("out of range");
  });

  it("copies backing bytes at the public boundary: source mutation before/after caches never leaks", () => {
    const anchors = [anchorAt(500), anchorAt(501)];
    const bytes = encodeSnapshotLineageColumns(
      anchors,
      Uint32Array.from([11, 12]),
      Uint32Array.from([canonDigestU32("alpha"), canonDigestU32("beta")]),
      Uint32Array.from([rawDigestU32("alpha"), rawDigestU32("beta")]),
    );
    const view = loadedSnapshotViewFromBlob(bytes, 2, { snapshotId: 9, snapshotHash: "4:2:abc" })!;
    bytes[0] = 0xff;
    bytes[12] = anchors[0]!.charCodeAt(0) === 65 ? 66 : 65;
    expect(view.lineIdAt(0)).toBe(11);
    expect(view.anchorAt(0)).toBe(anchors[0]);
    expect(view.anchors()).toEqual(anchors);
    expect(Array.from(view.lineIds())).toEqual([11, 12]);
    const filledCanon = view.digests().canonHashes;
    bytes[4] = 0xff;
    bytes[8] = 0xff;
    expect(view.digests().canonHashes).toEqual(filledCanon);
    expect(view.canonHashAt(0)).toBe(canonDigestU32("alpha"));
    expect(view.rawHashAt(0)).toBe(rawDigestU32("alpha"));
    expect(view.anchorAt(1)).toBe(anchors[1]);
  });

  it("returns null for a blob whose length or anchors are invalid", () => {
    expect(
      loadedSnapshotViewFromBlob(new Uint8Array(16), 2, { snapshotId: 1, snapshotHash: "h" }),
    ).toBeNull();
    const bad = encodeSnapshotLineageColumns(
      [anchorAt(500)],
      Uint32Array.from([1]),
      Uint32Array.from([7]),
      Uint32Array.from([8]),
    );
    bad[12] = 0x01;
    expect(loadedSnapshotViewFromBlob(bad, 1, { snapshotId: 1, snapshotHash: "h" })).toBeNull();
  });

  it("returns a fresh copy from anchors()/lineIds()/digests() on every call (#477)", () => {
    const anchors = [anchorAt(500), anchorAt(501)];
    const canon = Uint32Array.from([canonDigestU32("alpha"), canonDigestU32("beta")]);
    const raw = Uint32Array.from([rawDigestU32("alpha"), rawDigestU32("beta")]);
    const bytes = encodeSnapshotLineageColumns(anchors, Uint32Array.from([11, 12]), canon, raw);
    const view = loadedSnapshotViewFromBlob(bytes, 2, { snapshotId: 9, snapshotHash: "4:2:abc" })!;
    const anchors1 = view.anchors();
    const anchors2 = view.anchors();
    expect(anchors1).not.toBe(anchors2);
    expect(anchors1).toEqual(anchors2);
    anchors1[0] = "ZZZZ";
    expect(view.anchors()).toEqual(anchors);
    const ids1 = view.lineIds();
    const ids2 = view.lineIds();
    expect(ids1).not.toBe(ids2);
    expect(Array.from(ids1)).toEqual([11, 12]);
    ids1[0] = 999;
    expect(Array.from(view.lineIds())).toEqual([11, 12]);
    const digests1 = view.digests();
    digests1.canonHashes[0] = 999;
    digests1.rawHashes![0] = 999;
    expect(Array.from(view.digests().canonHashes)).toEqual(Array.from(canon));
    expect(Array.from(view.digests().rawHashes!)).toEqual(Array.from(raw));
  });

  it("decodes anchors/lineIds/digests byte-identical to an independent raw-bytes oracle (#477)", () => {
    const anchorsIn = [anchorAt(500), anchorAt(501), anchorAt(502)];
    const idsIn = Uint32Array.from([11, 12, 13]);
    const canonIn = Uint32Array.from([
      canonDigestU32("alpha"),
      canonDigestU32("beta"),
      canonDigestU32("gamma"),
    ]);
    const rawIn = Uint32Array.from([
      rawDigestU32("alpha"),
      rawDigestU32("beta"),
      rawDigestU32("gamma"),
    ]);
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — oracle decoded straight from packed bytes (16 B/line; anchor at +12, first byte masked 0x7f), independent of the view decode.
    const oracle = (packed: Uint8Array) => {
      const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
      return {
        anchors: [0, 1, 2].map((index) =>
          String.fromCharCode(
            packed[index * 16 + 12]! & 0x7f,
            packed[index * 16 + 13]!,
            packed[index * 16 + 14]!,
            packed[index * 16 + 15]!,
          ),
        ),
        ids: [0, 1, 2].map((index) => dv.getUint32(index * 16, true)),
        canon: [0, 1, 2].map((index) => dv.getUint32(index * 16 + 4, true)),
        raw: [0, 1, 2].map((index) => dv.getUint32(index * 16 + 8, true)),
      };
    };
    const packed = encodeSnapshotLineageColumns(anchorsIn, idsIn, canonIn, rawIn);
    const view = loadedSnapshotViewFromBlob(packed, 3, {
      snapshotId: 9,
      snapshotHash: "4:3:abc",
    })!;
    const expected = oracle(packed);
    expect(Array.from(view.bytes)).toEqual(Array.from(packed));
    expect(view.anchors()).toEqual(expected.anchors);
    expect(Array.from(view.lineIds())).toEqual(expected.ids);
    expect(Array.from(view.digests().canonHashes)).toEqual(expected.canon);
    expect(Array.from(view.digests().rawHashes!)).toEqual(expected.raw);
    expect(view.anchorAt(2)).toBe(expected.anchors[2]);
    expect(view.lineIdAt(1)).toBe(expected.ids[1]);
    expect(view.canonHashAt(0)).toBe(expected.canon[0]);
    expect(view.rawHashAt(2)).toBe(expected.raw[2]);
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — legacy no-raw rows carry the 0x80 bit on the first anchor byte and report rawHashes undefined.
    const legacyPacked = encodeSnapshotLineageColumns(anchorsIn, idsIn, canonIn, null);
    const legacyView = loadedSnapshotViewFromBlob(legacyPacked, 3, {
      snapshotId: 10,
      snapshotHash: "4:3:abc",
    })!;
    const legacyExpected = oracle(legacyPacked);
    expect(legacyView.anchors()).toEqual(legacyExpected.anchors);
    expect(Array.from(legacyView.lineIds())).toEqual(legacyExpected.ids);
    expect(Array.from(legacyView.digests().canonHashes)).toEqual(legacyExpected.canon);
    expect(legacyView.digests().rawHashes).toBeUndefined();
    expect(legacyView.rawHashAt(0)).toBeNull();
  });

  it("refuses a blob with any malformed anchor byte or wrong length (#477)", () => {
    const valid = encodeSnapshotLineageColumns(
      [anchorAt(500), anchorAt(501)],
      Uint32Array.from([11, 12]),
      Uint32Array.from([7, 8]),
      Uint32Array.from([9, 10]),
    );
    for (const offset of [12, 13, 14, 15, 28, 29, 30, 31]) {
      const bad = Uint8Array.from(valid);
      bad[offset] = 0x01;
      expect(loadedSnapshotViewFromBlob(bad, 2, { snapshotId: 1, snapshotHash: "h" })).toBeNull();
    }
    expect(
      loadedSnapshotViewFromBlob(Uint8Array.from(valid.subarray(0, 31)), 2, {
        snapshotId: 1,
        snapshotHash: "h",
      }),
    ).toBeNull();
    expect(
      loadedSnapshotViewFromBlob(Uint8Array.from([...valid, 0]), 2, {
        snapshotId: 1,
        snapshotHash: "h",
      }),
    ).toBeNull();
  });
});

describe("LineTable splice carries digests (lineage bytes removed, #453 round-1)", () => {
  it("hashes only the inserted line (fused digest spy) and splices digests span-locally", () => {
    const path = "/abs/test/splice-453.ts";
    const lines = ["one", "two", "three", "four", "five"];
    const anchors = [500, 501, 502, 503, 504].map(anchorAt);
    const ids = [10, 11, 12, 13, 14];
    const canon = Uint32Array.from(lines, (line) => canonDigestU32(line));
    const raw = Uint32Array.from(lines, (line) => rawDigestU32(line));
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
      lineIds: ids,
      canonHashes: canon,
      rawHashes: raw,
    });
    const pathSeed = xxh32(canonicalAnchorPath(path));
    xxh32Calls.length = 0;
    const result = table.splice({
      content: "one\ntwo\nchanged\nfour\nfive\n",
      spans: [{ startLine: 3, endLine: 3, lines: ["changed"] }],
      pathSeed,
    });
    expect(xxh32Calls).toEqual(["changed", "changed"]);
    expect(Array.from(result.digests().canonHashes)).toEqual(
      result.lines.map((line) => canonDigestU32(line)),
    );
    expect(Array.from(result.digests().rawHashes)).toEqual(
      result.lines.map((line) => rawDigestU32(line)),
    );
    expect(result.lineIds).toEqual([10, 11, null, 13, 14]);
    expect(result.anchors[0]).toBe(anchors[0]);
    expect(result.anchors[4]).toBe(anchors[4]);
    expect(result.anchors[2]).not.toBe(anchors[2]);
    const identified = result.withIdentity(result.anchors, [10, 11, 99, 13, 14]);
    expect(identified.lineIds[2]).toBe(99);
    expect(identified.anchors).toEqual(result.anchors);
  });

  it("splices insert + replace + delete spans, shifting ids and carrying digests", () => {
    const path = "/abs/test/splice-multi-453.ts";
    const lines = ["a", "b", "c", "d", "e", "f"];
    const anchors = [600, 601, 602, 603, 604, 605].map(anchorAt);
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
      lineIds: [1, 2, 3, 4, 5, 6],
      canonHashes: Uint32Array.from(lines, (line) => canonDigestU32(line)),
      rawHashes: Uint32Array.from(lines, (line) => rawDigestU32(line)),
    });
    const result = table.splice({
      content: "ins\na\nB\nc\nd\ne\n",
      spans: [
        { startLine: 1, endLine: 0, lines: ["ins"] },
        { startLine: 2, endLine: 2, lines: ["B"] },
        { startLine: 6, endLine: 6, lines: [] },
      ],
      pathSeed: xxh32(canonicalAnchorPath(path)),
    });
    expect(result.lines).toEqual(["ins", "a", "B", "c", "d", "e"]);
    expect(result.lineIds).toEqual([null, 1, null, 3, 4, 5]);
    expect(result.anchors).toHaveLength(6);
    expect(new Set(result.anchors).size).toBe(6);
    expect(result.anchors[1]).toBe(table.anchors[0]);
    expect(result.anchors[3]).toBe(table.anchors[2]);
    expect(result.anchors[5]).toBe(table.anchors[4]);
    expect(Array.from(result.digests().canonHashes)).toEqual(
      result.lines.map((line) => canonDigestU32(line)),
    );
    expect(Array.from(result.digests().rawHashes)).toEqual(
      result.lines.map((line) => rawDigestU32(line)),
    );
  });

  it("drops mis-sized digest seeds instead of trusting them", () => {
    const table = LineTable.fromLines({
      content: "alpha\n",
      lines: ["alpha"],
      anchors: [anchorAt(500)],
      canonHashes: new Uint32Array(3),
      rawHashes: new Uint32Array(3),
    });
    expect(table.canonHashes()).toHaveLength(1);
    expect(Array.from(table.digests().canonHashes)).toEqual([canonDigestU32("alpha")]);
  });
});

describe("LineTable has no lineage-bytes API (#453 round-3 deletion)", () => {
  const path = "/abs/test/lineage-453.ts";
  const lines = ["one", "two", "three"];
  const anchors = [500, 501, 502].map(anchorAt);
  const canon = Uint32Array.from(lines, (line) => canonDigestU32(line));
  const raw = Uint32Array.from(lines, (line) => rawDigestU32(line));

  it("exposes no lineageBytes method or pack helper on tables, splices, or withIdentity", () => {
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
      lineIds: [10, 11, 12],
      canonHashes: canon,
      rawHashes: raw,
    });
    const bag = table as unknown as Record<string, unknown>;
    expect(bag.lineageBytes).toBeUndefined();
    expect((LineTable as unknown as Record<string, unknown>).lineageBytesFromView).toBeUndefined();
    const result = table.splice({
      content: "one\ntwo\nchanged\n",
      spans: [{ startLine: 3, endLine: 3, lines: ["changed"] }],
      pathSeed: xxh32(canonicalAnchorPath(path)),
    });
    expect((result as unknown as Record<string, unknown>).lineageBytes).toBeUndefined();
    const identified = result.withIdentity(result.anchors, [10, 11, 99]);
    expect((identified as unknown as Record<string, unknown>).lineageBytes).toBeUndefined();
    expect(identified.lineIds).toEqual([10, 11, 99]);
    expect(Array.from(identified.digests().canonHashes)).toEqual([
      ...Array.from(canon.slice(0, 2)),
      canonDigestU32("changed"),
    ]);
  });

  it("mutation after digest seed does not corrupt the table caches", () => {
    const canonSeed = Uint32Array.from(canon);
    const rawSeed = Uint32Array.from(raw);
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
      lineIds: [10, 11, 12],
      canonHashes: canonSeed,
      rawHashes: rawSeed,
    });
    canonSeed[0] = 0xdead;
    rawSeed[0] = 0xbeef;
    expect(Array.from(table.digests().canonHashes)).toEqual(Array.from(canon));
    expect(Array.from(table.digests().rawHashes)).toEqual(Array.from(raw));
    const escaped = table.digests();
    escaped.canonHashes[0] = 0xdead;
    expect(table.digests().canonHashes[0]).toBe(canon[0]);
  });

  it("misaligned lineIds refuse construction", () => {
    expect(() =>
      LineTable.fromLines({
        content: `${lines.join("\n")}\n`,
        lines,
        anchors,
        lineIds: [10, 11],
      }),
    ).toThrow("one-per-line");
    expect(() =>
      LineTable.fromLines({
        content: `${lines.join("\n")}\n`,
        lines,
        anchors,
        lineIds: [],
      }),
    ).toThrow("one-per-line");
  });
});

describe("sparse used-anchor accounting (#453 round-2)", () => {
  interface UsedShape {
    sparse?: SparseUsedIndexSet | undefined;
    count: number;
    bits: Uint32Array;
  }

  it("starts as an open-addressed Uint32Array index set with the digit reservation counted, clones independently", () => {
    const used = newAnchorUsedBits() as unknown as UsedShape;
    expect(used.sparse).toBeDefined();
    expect(used.sparse!.table).toBeInstanceOf(Uint32Array);
    expect(used.sparse!.table.length).toBe(16);
    expect(used.sparse!.size).toBe(0);
    expect(used.bits).toHaveLength(0);
    const before = used.count;
    markAnchorUsedBit(used, "1234");
    expect(used.count).toBe(before);
    const idx = markAnchorUsedBit(used, anchorAt(123_456));
    expect(used.count).toBe(before + 1);
    expect(used.sparse!.table.includes(idx)).toBe(true);
    expect(used.sparse!.table.includes(SPARSE_INDEX_EMPTY)).toBe(true);

    const clone = cloneAnchorUsedBits(used) as unknown as UsedShape;
    markAnchorUsedBit(clone, anchorAt(654_321));
    expect(used.sparse!.table.includes(654_321)).toBe(false);
    expect(clone.sparse!.table.includes(654_321)).toBe(true);
    expect(clone.count).toBe(used.count + 1);
  });

  it("grows by rehashing past 50% load without losing entries", () => {
    const used = newAnchorUsedBits() as unknown as UsedShape;
    for (let index = 0; index < 1_000; index++) markAnchorUsedBit(used, anchorAt(300_000 + index));
    expect(used.sparse!.table.length).toBeGreaterThan(16);
    expect(used.sparse!.size).toBe(1_000);
    for (let index = 0; index < 1_000; index += 97) {
      expect(used.sparse!.table.includes(300_000 + index)).toBe(true);
    }
  });

  it("promotes to the full bitset at a small pinned threshold and keeps allocating", () => {
    const used = newSparseAnchorUsedBits(8) as unknown as UsedShape;
    let index = 200_000;
    while (used.sparse !== undefined) {
      markAnchorUsedBit(used, anchorAt(index++));
      if (index > 200_100) break;
    }
    expect(used.sparse).toBeUndefined();
    expect(used.bits.length).toBeGreaterThan(0);
    expect((used.bits[200_000 >>> 5]! >>> (200_000 & 31)) & 1).toBe(1);
    const countBefore = used.count;
    const again = markAnchorUsedBit(used, anchorAt(200_000));
    expect(used.count).toBe(countBefore);
    expect(again).toBe(200_000);
  });

  it("default constructor is the one sparse path; only the cold dense constructor starts dense (#453 round-3)", () => {
    const sparse = newAnchorUsedBits() as unknown as UsedShape;
    expect(sparse.sparse).toBeDefined();
    expect(sparse.bits).toHaveLength(0);
    expect(sparse.sparse!.promoteAt).toBe(SPARSE_USED_THRESHOLD);
    expect(SPARSE_USED_THRESHOLD).toBe(131_072);

    const dense = newDenseAnchorUsedBits(BITSET_MIN_EXPECTED_USED + 1) as unknown as UsedShape;
    expect(dense.sparse).toBeUndefined();
    expect(dense.bits.length).toBeGreaterThan(0);

    expect((newSparseAnchorUsedBits() as unknown as UsedShape).sparse!.promoteAt).toBe(
      SPARSE_USED_THRESHOLD,
    );
    const coldSmall = newDenseAnchorUsedBits() as unknown as UsedShape;
    expect(coldSmall.sparse).toBeDefined();
    expect(coldSmall.bits).toHaveLength(0);
  });

  it("promotes at the sparse/bitset byte crossover by default, not near hash-space saturation", () => {
    const used = newAnchorUsedBits() as unknown as UsedShape;
    for (let index = 0; index <= SPARSE_USED_THRESHOLD; index++) {
      markAnchorUsedBit(used, anchorAt(500_000 + index));
    }
    expect(used.sparse).toBeUndefined();
    expect(used.bits.length).toBeGreaterThan(0);
  });

  it("pre-sized sparse sets match default-grown outcomes across reserved, duplicate, allocation, and clone cases", () => {
    const runScenario = (used: ReturnType<typeof newAnchorUsedBits>): unknown[] => {
      const out: unknown[] = [];
      const reservedIdx = markAnchorUsedBit(used, "1234");
      out.push(["reserved", reservedIdx, used.count]);
      for (let index = 0; index < 2_000; index++)
        markAnchorUsedBit(used, anchorAt(500_000 + index));
      markAnchorUsedBit(used, anchorAt(500_000));
      markAnchorUsedBit(used, "1234");
      out.push(["count", used.count]);
      const hint = { value: 0 };
      for (const base of [500_000, 500_001, 501_999, reservedIdx, 654_321]) {
        out.push(allocateAnchorBit(used, base, hint));
      }
      out.push(["count-after-alloc", used.count]);
      const clone = cloneAnchorUsedBits(used);
      out.push(["clone-count", clone.count, allocateAnchorBit(clone, 500_000, { value: 0 })]);
      out.push(["count-after-clone-alloc", used.count]);
      return out;
    };
    const grown = newAnchorUsedBits();
    const presized = newSparseAnchorUsedBits(SPARSE_USED_THRESHOLD, 5_000) as unknown as UsedShape;
    expect(presized.sparse!.table.length).toBe(16_384);
    expect(presized.sparse!.promoteAt).toBe(SPARSE_USED_THRESHOLD);
    expect(runScenario(presized)).toEqual(runScenario(grown));
  });

  it("pre-size allocates the final power-of-two table once, capped at 262144 slots, with no-arg defaults at 16 slots", () => {
    const shape = (used: ReturnType<typeof newSparseAnchorUsedBits>): UsedShape =>
      used as unknown as UsedShape;
    expect(shape(newSparseAnchorUsedBits()).sparse!.table.length).toBe(16);
    expect(shape(newSparseAnchorUsedBits()).sparse!.promoteAt).toBe(SPARSE_USED_THRESHOLD);
    expect(shape(newSparseAnchorUsedBits(8)).sparse!.table.length).toBe(16);
    expect(shape(newSparseAnchorUsedBits(8)).sparse!.promoteAt).toBe(8);
    expect(shape(newAnchorUsedBits()).sparse!.table.length).toBe(16);
    expect(shape(newSparseAnchorUsedBits(undefined, 0)).sparse!.table.length).toBe(16);
    expect(shape(newSparseAnchorUsedBits(undefined, 8)).sparse!.table.length).toBe(16);
    expect(shape(newSparseAnchorUsedBits(undefined, 30_000)).sparse!.table.length).toBe(65_536);
    expect(shape(newSparseAnchorUsedBits(undefined, 100_000)).sparse!.table.length).toBe(262_144);
    expect(shape(newSparseAnchorUsedBits(undefined, 131_072)).sparse!.table.length).toBe(262_144);
    expect(shape(newSparseAnchorUsedBits(undefined, 131_073)).sparse!.table.length).toBe(262_144);
    expect(shape(newSparseAnchorUsedBits(undefined, 300_000)).sparse!.table.length).toBe(262_144);
    expect(shape(newSparseAnchorUsedBits(undefined, 300_000)).sparse).toBeDefined();
    expect(SPARSE_TABLE_MAX_SLOTS).toBe(262_144);
  });

  it("over-cap pre-sized sparse still promotes at promoteAt during marking with the same outcomes as default-grown", () => {
    const runScenario = (used: ReturnType<typeof newSparseAnchorUsedBits>): unknown[] => {
      const out: unknown[] = [];
      for (let index = 0; index < 200; index++) {
        markAnchorUsedBit(used, anchorAt(700_000 + index));
        if (index % 17 === 0) markAnchorUsedBit(used, anchorAt(700_000));
      }
      const shape = used as unknown as UsedShape;
      out.push(["promoted", shape.sparse === undefined, shape.bits.length > 0, used.count]);
      const hint = { value: 0 };
      for (const base of [700_000, 700_050, 900_000]) out.push(allocateAnchorBit(used, base, hint));
      out.push(["count", used.count]);
      return out;
    };
    const capped = newSparseAnchorUsedBits(64, 300_000) as unknown as UsedShape;
    expect(capped.sparse!.table.length).toBe(262_144);
    expect(capped.bits).toHaveLength(0);
    expect(runScenario(capped)).toEqual(runScenario(newSparseAnchorUsedBits(64)));
  });

  it("LineTable ensureUsedBits pre-sizes from anchors plus blockedSeed and caps the sparse table at 262144 slots", () => {
    const anchors = Array.from({ length: 140_000 }, (_, index) =>
      anchorAt(500_000 + (index % 100)),
    );
    const lines = Array.from({ length: 140_000 }, (_, index) => `line ${index}`);
    const blockedSeed = Array.from({ length: 10_000 }, (_, index) => anchorAt(600_000 + index));
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
      blockedHashes: blockedSeed,
    });
    const resultLines = [...lines];
    resultLines[0] = "changed";
    const result = table.splice({
      content: `${resultLines.join("\n")}\n`,
      spans: [{ startLine: 1, endLine: 1, lines: ["changed"] }],
      pathSeed: xxh32(canonicalAnchorPath("/abs/test/presize-cap-481.ts")),
      lines: resultLines,
    });
    const sourceUsed = (table as unknown as { usedBits: UsedShape }).usedBits;
    expect(sourceUsed.sparse).toBeDefined();
    expect(sourceUsed.sparse!.table.length).toBeLessThanOrEqual(262_144);
    expect(sourceUsed.sparse!.table.length).toBe(262_144);
    expect(result.anchors).toHaveLength(140_000);
    expect(result.lines[0]).toBe("changed");
    expect(result.anchors[1]).toBe(anchors[1]);
  });

  it("LineTable above promoteAt still promotes during ensureUsedBits marking and splices correctly", () => {
    const anchors = Array.from({ length: 140_000 }, (_, index) => anchorAt(500_000 + index));
    const lines = Array.from({ length: 140_000 }, (_, index) => `line ${index}`);
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
    });
    const resultLines = [...lines];
    resultLines[69_999] = "changed";
    const result = table.splice({
      content: `${resultLines.join("\n")}\n`,
      spans: [{ startLine: 70_000, endLine: 70_000, lines: ["changed"] }],
      pathSeed: xxh32(canonicalAnchorPath("/abs/test/presize-promote-481.ts")),
      lines: resultLines,
    });
    const used = (result as unknown as { usedBits: UsedShape }).usedBits;
    expect(used.sparse).toBeUndefined();
    expect(used.bits.length).toBeGreaterThan(0);
    expect(result.anchors).toHaveLength(140_000);
    expect(result.lines[69_999]).toBe("changed");
    expect(result.anchors[0]).toBe(anchors[0]);
    expect(result.anchors[139_999]).toBe(anchors[139_999]);
  });

  it("30k single-line splice retains sparse accounting and never clones a dense bitset", () => {
    const path = "/abs/test/splice-sparse-453.ts";
    const lines = Array.from({ length: 30_000 }, (_, index) => `line ${index}`);
    const anchors = Array.from({ length: 30_000 }, (_, index) => anchorAt(500_000 + index));
    const resultLines = [...lines];
    resultLines[14_999] = "changed";
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
    });
    const result = table.splice({
      content: `${resultLines.join("\n")}\n`,
      spans: [{ startLine: 15_000, endLine: 15_000, lines: ["changed"] }],
      pathSeed: xxh32(canonicalAnchorPath(path)),
      lines: resultLines,
    });
    const used = (result as unknown as { usedBits: UsedShape }).usedBits;
    expect(used.sparse).toBeDefined();
    expect(used.sparse!.table).toBeInstanceOf(Uint32Array);
    expect(used.bits).toHaveLength(0);
    expect(result.anchors).toHaveLength(30_000);
    expect(result.lines[14_999]).toBe("changed");
    expect(result.anchors[0]).toBe(anchors[0]);
    expect(result.anchors[29_999]).toBe(anchors[29_999]);
  });

  it("100k single-line splice keeps sparse accounting sub-linear: no dense bitset allocation or clone", () => {
    const path = "/abs/test/splice-sparse-100k-453.ts";
    const lines = Array.from({ length: 100_000 }, (_, index) => `line ${index}`);
    const anchors = Array.from({ length: 100_000 }, (_, index) => anchorAt(500_000 + index));
    const resultLines = [...lines];
    resultLines[49_999] = "changed";
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
    });
    const result = table.splice({
      content: `${resultLines.join("\n")}\n`,
      spans: [{ startLine: 50_000, endLine: 50_000, lines: ["changed"] }],
      pathSeed: xxh32(canonicalAnchorPath(path)),
      lines: resultLines,
    });
    const used = (result as unknown as { usedBits: UsedShape }).usedBits;
    expect(used.bits).toHaveLength(0);
    expect(used.sparse).toBeDefined();
    expect(used.sparse!.table).toBeInstanceOf(Uint32Array);
    expect(used.sparse!.table.length).toBeLessThanOrEqual(262_144);
    expect(used.sparse!.table.length).toBeLessThan(HASH_SPACE / 32);
    expect(used.sparse!.size).toBeGreaterThan(90_000);
    expect(result.anchors).toHaveLength(100_000);
    expect(result.lines[49_999]).toBe("changed");
    expect(result.anchors[0]).toBe(anchors[0]);
    expect(result.anchors[99_999]).toBe(anchors[99_999]);
  });
});
async function withTempHome(
  run: (store: Awaited<ReturnType<typeof loadHashStore>>) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-view-453-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run(await loadHashStore());
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

describe("hashesFor checksum threading (#453)", () => {
  it("verifies a precomputed snapshotHash against content exactly once on a warm hit (#453 round-3)", async () => {
    await withTempHome(async (store) => {
      const path = "/checksum-thread.ts";
      const content = "alpha\nbeta\n";
      const io = snapshotIOFor(store);
      const warm = await hashesFor(content, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      const precomputed = snapshotHashFor(content);
      checksumCalls.length = 0;

      const result = await hashesForDetailed(content, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
        snapshotHash: precomputed,
      });
      const hit = result.hashes;
      expect(hit).toEqual(warm);
      expect(checksumCalls).toHaveLength(1);
      expect(result.view).toBeDefined();
      expect(result.view!.anchors()).toEqual(warm);
      expect(result.canonHashes).toEqual(
        Uint32Array.from(["alpha", "beta"], (line) => canonDigestU32(line)),
      );
    });
  });
  it("threads a verified precomputed hash on a checksum miss (alignment) with aligned lineIds out (#453 round-3)", async () => {
    await withTempHome(async (store) => {
      const path = "/miss-thread.ts";
      const io = snapshotIOFor(store);
      await hashesFor("alpha\nbeta\n", {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      const drifted = "alpha\nbravo\ncharlie\n";
      const precomputed = snapshotHashFor(drifted);
      checksumCalls.length = 0;
      const result = await hashesForDetailed(drifted, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "bravo", "charlie"],
        snapshotHash: precomputed,
      });
      const hit = result.hashes;
      expect(hit).toHaveLength(3);
      expect(checksumCalls.length).toBeLessThanOrEqual(2);
      expect(result.lineIds).toHaveLength(3);
      expect(result.lineIds![0]).not.toBeNull();
      expect(result.canonHashes).toHaveLength(3);
    });
  });

  it("rejects malformed precomputed hashes and recomputes instead of trusting them", async () => {
    await withTempHome(async (store) => {
      const path = "/malformed-hash.ts";
      const content = "alpha\nbeta\n";
      const io = snapshotIOFor(store);
      const warm = await hashesFor(content, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      for (const malformed of [
        "4:2:",
        "4:2:a:b",
        "9:2:abc",
        "4:9:abc",
        "4:2:abc",
        "4:2:zzzzzzzzzzzzzzzz",
      ]) {
        checksumCalls.length = 0;
        const hit = await hashesFor(content, {
          path,
          persist: false,
          snapshotIO: io,
          lines: ["alpha", "beta"],
          snapshotHash: malformed,
        });
        expect(hit).toEqual(warm);
        expect(checksumCalls.length).toBeGreaterThan(0);
      }
    });
  });
});

describe("lookupSnapshotHit single anchors() call (#478)", () => {
  function countingView(view: LoadedSnapshotView, counter: { calls: number }): LoadedSnapshotView {
    return {
      ...view,
      anchors: () => {
        counter.calls++;
        return view.anchors();
      },
    };
  }

  function viewFor(anchors: string[], lines: string[], snapshotHash: string): LoadedSnapshotView {
    const bytes = encodeSnapshotLineageColumns(
      anchors,
      Uint32Array.from(anchors, (_, index) => index + 1),
      Uint32Array.from(lines, (line) => canonDigestU32(line)),
      Uint32Array.from(lines, (line) => rawDigestU32(line)),
    );
    const view = loadedSnapshotViewFromBlob(bytes, anchors.length, { snapshotId: 1, snapshotHash });
    if (view === null) throw new Error("fixture view must decode");
    return view;
  }

  function fakeIO(
    view: LoadedSnapshotView | undefined,
    counter: { calls: number },
  ): HashSnapshotIO {
    return {
      get: async () => undefined,
      getView: async () => (view === undefined ? undefined : countingView(view, counter)),
      upsert: async () => {},
      latestLineage: async () => undefined,
    };
  }

  it("hit returns the exact anchors, checksum-backed view and calls anchors() exactly once", async () => {
    const lines = ["alpha", "beta"];
    const content = "alpha\nbeta\n";
    const anchors = [anchorAt(700), anchorAt(701)];
    const view = viewFor(anchors, lines, snapshotHashFor(content));
    const counter = { calls: 0 };
    const result = await hashesForDetailed(content, {
      path: "/single-anchors-hit.ts",
      persist: false,
      snapshotIO: fakeIO(view, counter),
      lines,
    });
    expect(counter.calls).toBe(1);
    expect(result.hashes).toEqual(anchors);
    expect(result.view).toBeDefined();
    expect(result.view!.snapshotHash).toBe(snapshotHashFor(content));
    expect(result.lineIds).toEqual([1, 2]);
    expect(result.view!.anchors()).toEqual(anchors);
  });

  it("lineCount mismatch is a miss and never materializes anchors", async () => {
    const lines = ["alpha", "beta", "charlie"];
    const content = "alpha\nbeta\ncharlie\n";
    const view = viewFor([anchorAt(700), anchorAt(701)], lines.slice(0, 2), "4:2:abc");
    const counter = { calls: 0 };
    const result = await hashesForDetailed(content, {
      path: "/single-anchors-mismatch.ts",
      persist: false,
      snapshotIO: fakeIO(view, counter),
      lines,
    });
    expect(counter.calls).toBe(0);
    expect(result.view).toBeUndefined();
    expect(result.hashes).toHaveLength(3);
  });

  it("a legacy 0-line view against disagreeing content is a miss with no anchors() call", async () => {
    const view = viewFor([], [], "4:0:abc");
    const counter = { calls: 0 };
    const result = await hashesForDetailed("alpha\nbeta\n", {
      path: "/single-anchors-empty.ts",
      persist: false,
      snapshotIO: fakeIO(view, counter),
      lines: ["alpha", "beta"],
    });
    expect(counter.calls).toBe(0);
    expect(result.view).toBeUndefined();
    expect(result.hashes).toHaveLength(2);
  });

  it("preserves duplicate-anchor and anchor-mismatch views byte-identically (length-only seam)", async () => {
    const lines = ["alpha", "beta"];
    const content = "alpha\nbeta\n";
    for (const anchors of [
      ["AAAA", "AAAA"],
      [anchorAt(900), anchorAt(901)],
    ]) {
      const view = viewFor(anchors, lines, snapshotHashFor(content));
      const counter = { calls: 0 };
      const result = await hashesForDetailed(content, {
        path: "/single-anchors-parity.ts",
        persist: false,
        snapshotIO: fakeIO(view, counter),
        lines,
      });
      expect(counter.calls).toBe(1);
      expect(result.hashes).toEqual(anchors);
    }
  });

  it("a throwing getView fails closed to a fresh derivation", async () => {
    const io: HashSnapshotIO = {
      get: async () => undefined,
      getView: async () => {
        throw new Error("store exploded");
      },
      upsert: async () => {},
      latestLineage: async () => undefined,
    };
    const result = await hashesForDetailed("alpha\nbeta\n", {
      path: "/single-anchors-throw.ts",
      persist: false,
      snapshotIO: io,
      lines: ["alpha", "beta"],
    });
    expect(result.view).toBeUndefined();
    expect(result.hashes).toHaveLength(2);
  });

  it("snapshot-hit lineIds is a plain (number|null)[] copy matching lineIds()/lineIdAt(i) at every line, read exactly once (#479)", async () => {
    const lines = ["alpha", "beta", "charlie", "delta"];
    const content = "alpha\nbeta\ncharlie\ndelta\n";
    const anchors = [1000, 1001, 1002, 1003].map(anchorAt);
    const ids = [101, 202, 303, 404];
    const bytes = encodeSnapshotLineageColumns(
      anchors,
      Uint32Array.from(ids),
      Uint32Array.from(lines, (line) => canonDigestU32(line)),
      Uint32Array.from(lines, (line) => rawDigestU32(line)),
    );
    const fixture = loadedSnapshotViewFromBlob(bytes, anchors.length, {
      snapshotId: 7,
      snapshotHash: snapshotHashFor(content),
    });
    if (fixture === null) throw new Error("fixture view must decode");
    let lineIdsCalls = 0;
    const counting: LoadedSnapshotView = {
      ...fixture,
      lineIds: () => {
        lineIdsCalls++;
        return fixture.lineIds();
      },
    };
    const counter = { calls: 0 };
    const result = await hashesForDetailed(content, {
      path: "/direct-lineids-hit.ts",
      persist: false,
      snapshotIO: fakeIO(counting, counter),
      lines,
    });
    expect(lineIdsCalls).toBe(1);
    expect(Array.isArray(result.lineIds)).toBe(true);
    expect(result.lineIds).not.toBeInstanceOf(Uint32Array);
    expect(result.lineIds).toEqual(ids);
    const expected = fixture.lineIds();
    for (let i = 0; i < lines.length; i++) {
      expect(result.lineIds![i]).toBe(expected[i]);
      expect(result.lineIds![i]).toBe(fixture.lineIdAt(i));
    }
    result.lineIds![0] = 999;
    expect(fixture.lineIdAt(0)).toBe(101);
  });

  it("snapshot-hit threads digests, view fields, checksum and hashes unchanged (#479)", async () => {
    const lines = ["alpha", "beta"];
    const content = "alpha\nbeta\n";
    const anchors = [anchorAt(1100), anchorAt(1101)];
    const view = viewFor(anchors, lines, snapshotHashFor(content));
    const counter = { calls: 0 };
    const result = await hashesForDetailed(content, {
      path: "/direct-lineids-digests.ts",
      persist: false,
      snapshotIO: fakeIO(view, counter),
      lines,
    });
    expect(result.hashes).toEqual(anchors);
    expect(result.view).toBeDefined();
    expect(result.view!.snapshotId).toBe(1);
    expect(result.view!.snapshotHash).toBe(snapshotHashFor(content));
    expect(result.view!.lineCount).toBe(2);
    expect(result.view!.anchors()).toEqual(anchors);
    expect(result.canonHashes).toEqual(Uint32Array.from(lines, (line) => canonDigestU32(line)));
    expect(result.rawHashes).toEqual(Uint32Array.from(lines, (line) => rawDigestU32(line)));
    expect(result.canonHashes).toEqual(result.view!.digests().canonHashes);
    expect(result.rawHashes).toEqual(result.view!.digests().rawHashes);
    expect(result.lineIds).toEqual([1, 2]);
  });

  it("aligned lineage-gap path keeps null at the inserted line and inherited ids in order (#479)", async () => {
    await withTempHome(async (store) => {
      const path = "/direct-lineids-gap.ts";
      const io = snapshotIOFor(store);
      await hashesFor("alpha\nbeta\n", {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      const hit = await hashesForDetailed("alpha\nbeta\n", {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      expect(hit.lineIds).toHaveLength(2);
      const drifted = await hashesForDetailed("alpha\nbravo\nbeta\n", {
        path,
        persist: false,
        snapshotIO: io,
        lines: ["alpha", "bravo", "beta"],
      });
      expect(drifted.view).toBeUndefined();
      expect(drifted.lineIds).toEqual([hit.lineIds![0], null, hit.lineIds![1]]);
      expect(drifted.hashes).toHaveLength(3);
    });
  });

  it("throwing getView fails closed with no lineIds or view on the fresh derivation (#479)", async () => {
    const io: HashSnapshotIO = {
      get: async () => undefined,
      getView: async () => {
        throw new Error("store exploded");
      },
      upsert: async () => {},
      latestLineage: async () => undefined,
    };
    const result = await hashesForDetailed("alpha\nbeta\n", {
      path: "/direct-lineids-throw.ts",
      persist: false,
      snapshotIO: io,
      lines: ["alpha", "beta"],
    });
    expect(result.view).toBeUndefined();
    expect(result.lineIds).toBeUndefined();
    expect(result.hashes).toHaveLength(2);
  });
});

describe("clean-hit upsert skip provenance (#453 round-1 M3)", () => {
  const path = "/clean-hit-skip.ts";
  const content = "alpha\nbravo\n";
  const descriptor = {
    path,
    snapshotHash: snapshotHashFor(content),
    lineCount: 2,
    hashes: ["AAAA", "BBBB"],
    content,
  };

  function snapshotIdOf(store: Awaited<ReturnType<typeof loadHashStore>>): number {
    const row = store.db
      .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
      .get(path, descriptor.snapshotHash) as { snapshot_id: number } | undefined;
    if (row === undefined) throw new Error(`missing seeded snapshot row for ${path}`);
    return row.snapshot_id;
  }

  function blobOf(store: Awaited<ReturnType<typeof loadHashStore>>): Uint8Array {
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — fail-closed resolver: a corrupt row resolves to null here, so
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — corrupt-state assertions must read rawLineageState, not this helper.
    const blob = snapshotLineageBlob(store.db, snapshotIdOf(store));
    if (blob === null) throw new Error("missing seeded lineage");
    return Uint8Array.from(blob);
  }

  type RawLineageState = {
    lineageMode: string | null;
    lineage: Uint8Array | null;
    chunks: { hash: Uint8Array; data: Uint8Array | null }[];
  };

  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — physical storage of the seeded row (manifest plus referenced chunk bytes, in manifest order, copied out of SQLite)
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — the resolver returns null for a corrupt chunk, so skip-vs-repair compares this raw state byte-for-byte instead of resolved packed bytes
  function rawLineageState(store: Awaited<ReturnType<typeof loadHashStore>>): RawLineageState {
    const row = store.db
      .prepare(
        "SELECT lineage, lineage_mode, line_count FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
      )
      .get(path, descriptor.snapshotHash) as
      | { lineage: Uint8Array | null; lineage_mode: string | null; line_count: number }
      | undefined;
    if (row === undefined) throw new Error(`missing seeded snapshot row for ${path}`);
    const lineage = row.lineage === null ? null : Uint8Array.from(row.lineage);
    const chunks: RawLineageState["chunks"] = [];
    if (row.lineage_mode === "chunked" && lineage !== null) {
      const hashes = parseChunkManifest(lineage, row.line_count);
      if (hashes === null) throw new Error("seeded chunked row has an invalid manifest");
      for (const hash of hashes) {
        const chunk = store.db
          .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
          .get(hash) as { data: Uint8Array } | undefined;
        chunks.push({
          hash: Uint8Array.from(hash),
          data: chunk === undefined ? null : Uint8Array.from(chunk.data),
        });
      }
    }
    return { lineageMode: row.lineage_mode ?? null, lineage, chunks };
  }

  function corruptBlob(store: Awaited<ReturnType<typeof loadHashStore>>): Uint8Array {
    const corrupted = blobOf(store);
    corrupted[12] = 0x01;
    const row = store.db
      .prepare(
        "SELECT lineage, lineage_mode, line_count FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
      )
      .get(path, descriptor.snapshotHash) as
      | { lineage: Uint8Array | null; lineage_mode: string | null; line_count: number }
      | undefined;
    if (row === undefined) throw new Error(`missing seeded snapshot row for ${path}`);
    if (row.lineage_mode === "chunked") {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — tamper the chunk row itself (manifest + mode stay chunked): chunk-hash
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — recomputation fails closed on the validating path, and the UPDATE
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — trigger bumps the chunk generation so assembled caches revalidate; byte 12 is line 1's first anchor byte in the first chunk, matching the packed-offset corruption above.
      const hashes = row.lineage === null ? null : parseChunkManifest(row.lineage, row.line_count);
      if (hashes === null || hashes.length === 0) {
        throw new Error("seeded chunked row has no chunks to corrupt");
      }
      const hash = hashes[0]!;
      const chunk = store.db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(hash) as { data: Uint8Array } | undefined;
      if (chunk === undefined) throw new Error("seeded chunked row is missing its first chunk");
      const data = Uint8Array.from(chunk.data);
      if (data.length <= 12) throw new Error("seeded chunk is too short to corrupt at byte 12");
      data[12] = 0x01;
      store.db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(data, hash);
    } else {
      store.db
        .prepare("UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE path = ?")
        .run(corrupted, path);
    }
    return corrupted;
  }

  function insertLease(
    store: Awaited<ReturnType<typeof loadHashStore>>,
    opts: { lineId: number; retired: boolean },
  ): void {
    store.db
      .prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at, retired_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "s-lease",
        path,
        anchorAt(900 + opts.lineId),
        opts.lineId,
        1,
        descriptor.snapshotHash,
        1,
        Date.now(),
        opts.retired ? Date.now() : null,
      );
  }

  function leaseRetiredAt(
    store: Awaited<ReturnType<typeof loadHashStore>>,
    lineId: number,
  ): unknown {
    const row = store.db
      .prepare("SELECT retired_at FROM served_leases WHERE file_path = ? AND line_id = ?")
      .get(path, lineId) as { retired_at: unknown } | undefined;
    return row?.retired_at;
  }

  it("never silently adopts a corrupt blob through the skip: no view provenance takes the validating path and repairs", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      insertLease(store, { lineId: 9998, retired: true });
      const corrupted = corruptBlob(store);
      upsertSnapshot(store, descriptor, { retireLeases: true });
      expect(blobOf(store)).not.toEqual(corrupted);
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
      expect(getSnapshotView(store, path, content)?.anchors()).toEqual(["AAAA", "BBBB"]);
    });
  });

  it("with retireLeases=false an active lease still takes the validating path (no skip)", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      insertLease(store, { lineId: 9997, retired: false });
      const corrupted = corruptBlob(store);
      upsertSnapshot(store, descriptor, { retireLeases: false });
      expect(blobOf(store)).not.toEqual(corrupted);
      expect(leaseRetiredAt(store, 9997)).toBeNull();
    });
  });

  it("retired-only leases + row-bound view skips observably: corrupt blob left unrepaired until a no-view call repairs it", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      const view = getSnapshotView(store, path, content)!;
      insertLease(store, { lineId: 9996, retired: true });
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — corrupt after minting the row-bound view: skip leaves blob untouched (fails if skip deleted); no-view control proves repair.
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — corrupt = tampered chunk bytes under a chunked manifest; the fail-closed resolver alone cannot read it back, so the untouched/repaired proof is the raw manifest+chunk state (rawLineageState).
      const corrupted = corruptBlob(store);
      const corruptState = rawLineageState(store);
      const snapshotId = snapshotIdOf(store);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — detectable only on the validating path: resolving the corrupt chunk fails closed
      expect(snapshotLineageBlob(store.db, snapshotId)).toBeNull();
      upsertSnapshot(store, { ...descriptor, snapshotView: view }, { retireLeases: true });
      expect(rawLineageState(store)).toEqual(corruptState);
      expect(snapshotLineageBlob(store.db, snapshotId)).toBeNull();
      upsertSnapshot(store, descriptor, { retireLeases: true });
      expect(rawLineageState(store)).not.toEqual(corruptState);
      expect(blobOf(store)).not.toEqual(corrupted);
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
      expect(getSnapshotView(store, path, content)?.anchors()).toEqual(["AAAA", "BBBB"]);
    });
  });

  it("a caller-minted fromBlob view stamped with the target row identity cannot take the skip", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      const meta = store.db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
        .get(path) as { snapshot_id: number };
      const forged = loadedSnapshotViewFromBlob(blobOf(store), 2, {
        snapshotId: meta.snapshot_id,
        snapshotHash: descriptor.snapshotHash,
      })!;
      expect(rowBoundLoadedViewMeta(forged)).toBeNull();
      insertLease(store, { lineId: 9992, retired: true });
      const corrupted = corruptBlob(store);
      upsertSnapshot(store, { ...descriptor, snapshotView: forged }, { retireLeases: true });
      expect(blobOf(store)).not.toEqual(corrupted);
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
    });
  });
  it("an active absent lease blocks the skip and retireAbsentLeases still retires it", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      const view = getSnapshotView(store, path, content)!;
      insertLease(store, { lineId: 9995, retired: false });
      upsertSnapshot(store, { ...descriptor, snapshotView: view }, { retireLeases: true });
      expect(leaseRetiredAt(store, 9995)).not.toBeNull();
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
    });
  });

  it("a plain-object spoof view cannot take the skip: validating path repairs the corrupt blob", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      const meta = store.db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
        .get(path) as { snapshot_id: number };
      const spoof = {
        snapshotId: meta.snapshot_id,
        snapshotHash: descriptor.snapshotHash,
        lineCount: 2,
        anchors: () => ["AAAA", "BBBB"],
        lineIds: () => Uint32Array.from([1, 2]),
        digests: () => ({
          canonHashes: new Uint32Array(2),
          rawHashes: new Uint32Array(2),
        }),
        anchorAt: () => "AAAA",
        lineIdAt: () => 1,
        canonHashAt: () => 0,
        rawHashAt: () => 0,
        entries: () => [],
        lineageBytes: () => new Uint8Array(32),
        bytes: new Uint8Array(32),
      } as never;
      insertLease(store, { lineId: 9994, retired: true });
      const corrupted = corruptBlob(store);
      upsertSnapshot(store, { ...descriptor, snapshotView: spoof }, { retireLeases: true });
      expect(blobOf(store)).not.toEqual(corrupted);
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
    });
  });

  it("a branded view minted for another snapshot row cannot take the skip", async () => {
    await withTempHome(async (store) => {
      const otherPath = "/clean-hit-other-row.ts";
      upsertSnapshot(store, descriptor);
      upsertSnapshot(store, { ...descriptor, path: otherPath });
      const otherView = getSnapshotView(store, otherPath, content)!;
      expect(otherView.snapshotHash).toBe(descriptor.snapshotHash);
      insertLease(store, { lineId: 9993, retired: true });
      const corrupted = corruptBlob(store);
      upsertSnapshot(store, { ...descriptor, snapshotView: otherView }, { retireLeases: true });
      expect(blobOf(store)).not.toEqual(corrupted);
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
    });
  });

  it("precomputed keys are content-bound by line_count at the store boundary", async () => {
    await withTempHome(async (store) => {
      const guardPath = "/precomputed-guard.ts";
      const contentA = "alpha\nbravo\n";
      const contentB = "alpha\nbravo\ncharlie\n";
      upsertSnapshot(store, {
        path: guardPath,
        snapshotHash: snapshotHashFor(contentA),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: contentA,
      });
      upsertSnapshot(store, {
        path: guardPath,
        snapshotHash: snapshotHashFor(contentB),
        lineCount: 3,
        hashes: ["AAAA", "BBBB", "CCCC"],
        content: contentB,
      });
      expect(getSnapshot(store, guardPath, contentB, "delete", snapshotHashFor(contentA))).toEqual([
        "AAAA",
        "BBBB",
        "CCCC",
      ]);
      expect(
        getSnapshotView(store, guardPath, contentB, "delete", snapshotHashFor(contentA))?.anchors(),
      ).toEqual(["AAAA", "BBBB", "CCCC"]);
      expect(getSnapshot(store, guardPath, contentB, "delete", "4:2:nothexchecksumzz")).toEqual([
        "AAAA",
        "BBBB",
        "CCCC",
      ]);
    });
  });

  it("a stale precomputed key with the same line count is rejected and the correct content's row wins", async () => {
    await withTempHome(async (store) => {
      const stalePath = "/precomputed-stale.ts";
      const right = "alpha\nbravo\n";
      const wrong = "gamma\ndelta\n";
      upsertSnapshot(store, {
        path: stalePath,
        snapshotHash: snapshotHashFor(wrong),
        lineCount: 2,
        hashes: ["WWWW", "XXXX"],
        content: wrong,
      });
      upsertSnapshot(store, {
        path: stalePath,
        snapshotHash: snapshotHashFor(right),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: right,
      });
      const staleKey = snapshotHashFor(wrong);
      expect(getSnapshot(store, stalePath, right, "delete", staleKey)).toEqual(["AAAA", "BBBB"]);
      expect(getSnapshotView(store, stalePath, right, "delete", staleKey)?.anchors()).toEqual([
        "AAAA",
        "BBBB",
      ]);
      expect(getSnapshot(store, stalePath, wrong, "delete", staleKey)).toEqual(["WWWW", "XXXX"]);
    });
  });

  it("a holder token minted for one content never validates another content (#453 round-3 follow-up)", async () => {
    await withTempHome(async (store) => {
      const tokenPath = "/token-bound.ts";
      const right = "alpha\nbravo\n";
      const wrong = "gamma\ndelta\n";
      upsertSnapshot(store, {
        path: tokenPath,
        snapshotHash: snapshotHashFor(wrong),
        lineCount: 2,
        hashes: ["WWWW", "XXXX"],
        content: wrong,
      });
      upsertSnapshot(store, {
        path: tokenPath,
        snapshotHash: snapshotHashFor(right),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: right,
      });
      const holderTable = LineTable.fromContent(wrong, ["WWWW", "XXXX"]);
      const wrongHash = holderTable.snapshotHash();
      checksumCalls.length = 0;
      expect(
        getSnapshotView(store, tokenPath, wrong, "delete", wrongHash, holderTable)?.anchors(),
      ).toEqual(["WWWW", "XXXX"]);
      expect(checksumCalls.length).toBe(0);
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — same holder and hash against different content must recompute and find that content's row.
      expect(getSnapshot(store, tokenPath, right, "delete", wrongHash, holderTable)).toEqual([
        "AAAA",
        "BBBB",
      ]);
      expect(checksumCalls.length).toBeGreaterThan(0);
    });
  });

  it("hashesFor with a stale supplied key and no row upserts under the computed hash, never the stale key", async () => {
    await withTempHome(async (store) => {
      const stalePath = "/precomputed-stale-upsert.ts";
      const io = snapshotIOFor(store);
      const content = "alpha\nbravo\n";
      const staleKey = snapshotHashFor("gamma\ndelta\n");
      const hashes = await hashesFor(content, {
        path: stalePath,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "bravo"],
        snapshotHash: staleKey,
      });
      expect(hashes).toHaveLength(2);
      const rows = store.db
        .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ?")
        .all(stalePath) as unknown as Array<{ snapshot_hash: string }>;
      expect(rows.map((row) => row.snapshot_hash)).toEqual([snapshotHashFor(content)]);
    });
  });

  it("snapshotLineageAnchorsMatch compares packed anchors byte-wise, legacy no-raw included (#453 round-3 follow-up)", () => {
    const anchors = ["AAAA", "BBBB"];
    const ids = Uint32Array.from([31, 32]);
    const canon = Uint32Array.from(anchors, (_, index) => 100 + index);
    const raw = Uint32Array.from([7, 8]);
    const withRaw = encodeSnapshotLineageColumns(anchors, ids, canon, raw);
    expect(snapshotLineageAnchorsMatch(withRaw, anchors)).toBe(true);
    expect(snapshotLineageAnchorsMatch(withRaw, ["AAAA", "BBBC"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(withRaw, ["AAAA"])).toBe(false);
    expect(snapshotLineageAnchorsMatch(withRaw, ["AAAA", "BB"])).toBe(false);
    const legacy = encodeSnapshotLineageColumns(anchors, ids, canon, null);
    expect(snapshotLineageAnchorsMatch(legacy, anchors)).toBe(true);
  });

  it("existing-row adoption requires matching anchors, otherwise the row is rebuilt", async () => {
    await withTempHome(async (store) => {
      const adoptPath = "/adoption-mismatch.ts";
      const adoptContent = "alpha\nbravo\n";
      upsertSnapshot(store, {
        path: adoptPath,
        snapshotHash: snapshotHashFor(adoptContent),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: adoptContent,
        lineIds: [31, 32],
      });
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — committed blob anchors rewritten in place under same row identity.
      const mismatched = encodeSnapshotLineageColumns(
        ["CCCC", "DDDD"],
        Uint32Array.from([31, 32]),
        Uint32Array.from(["alpha", "bravo"], (line) => canonDigestU32(line)),
        Uint32Array.from(["alpha", "bravo"], (line) => rawDigestU32(line)),
      );
      store.db
        .prepare("UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE path = ?")
        .run(mismatched, adoptPath);
      upsertSnapshot(store, {
        path: adoptPath,
        snapshotHash: snapshotHashFor(adoptContent),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: adoptContent,
        lineIds: [31, 32],
      });
      expect(getSnapshot(store, adoptPath, adoptContent)).toEqual(["AAAA", "BBBB"]);
    });
  });

  it("positions/lineIds fast paths require an equal precomputed hash and a branded view", async () => {
    await withTempHome(async (store) => {
      const fastPath = "/view-fast-path.ts";
      const fastContent = "alpha\nbravo\n";
      const fastHash = snapshotHashFor(fastContent);
      upsertSnapshot(store, {
        path: fastPath,
        snapshotHash: fastHash,
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: fastContent,
        lineIds: [11, 12],
      });
      const view = getSnapshotView(store, fastPath, fastContent)!;
      expect(positionsByIdentity(store, fastPath, fastContent, fastHash, view).get(11)).toBe(1);
      expect(positionsByIdentity(store, fastPath, fastContent, fastHash, view).get(12)).toBe(2);
      expect(
        lineIdsByLine(store, fastPath, fastContent, ["alpha", "bravo"], fastHash, view),
      ).toEqual([11, 12]);
      const spoof = {
        snapshotId: view.snapshotId,
        snapshotHash: fastHash,
        lineCount: 2,
        anchors: () => ["AAAA", "BBBB"],
        lineIds: () => Uint32Array.from([99, 98]),
        digests: () => ({ canonHashes: new Uint32Array(2), rawHashes: new Uint32Array(2) }),
        anchorAt: () => "AAAA",
        lineIdAt: () => 99,
        canonHashAt: () => 0,
        rawHashAt: () => 0,
        entries: () => [],
        lineageBytes: () => new Uint8Array(32),
        bytes: new Uint8Array(32),
      } as never;
      expect(
        Array.from(positionsByIdentity(store, fastPath, fastContent, fastHash, spoof).keys()),
      ).toEqual([11, 12]);
      expect(
        lineIdsByLine(store, fastPath, fastContent, ["alpha", "bravo"], fastHash, spoof),
      ).toEqual([11, 12]);
      expect(
        positionsByIdentity(store, fastPath, fastContent, undefined, view).get(99),
      ).toBeUndefined();
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — row ids rewritten to [77,78] under same identity; view ids [11,12] win only via genuine fast path.
      const rewritten = encodeSnapshotLineageColumns(
        ["AAAA", "BBBB"],
        Uint32Array.from([77, 78]),
        Uint32Array.from(["alpha", "bravo"], (line) => canonDigestU32(line)),
        Uint32Array.from(["alpha", "bravo"], (line) => rawDigestU32(line)),
      );
      store.db
        .prepare("UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE path = ?")
        .run(rewritten, fastPath);
      expect(positionsByIdentity(store, fastPath, fastContent, fastHash, view).get(11)).toBe(1);
      expect(
        positionsByIdentity(store, fastPath, fastContent, fastHash, view).get(77),
      ).toBeUndefined();
      expect(
        lineIdsByLine(store, fastPath, fastContent, ["alpha", "bravo"], fastHash, view),
      ).toEqual([11, 12]);
      expect(lineIdsByLine(store, fastPath, fastContent, ["alpha", "bravo"], fastHash)).toEqual([
        77, 78,
      ]);
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — cross-path row-bound view must be rejected.
      const otherFastPath = "/view-fast-path-other.ts";
      upsertSnapshot(store, {
        path: otherFastPath,
        snapshotHash: fastHash,
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: fastContent,
        lineIds: [21, 22],
      });
      expect(
        Array.from(positionsByIdentity(store, otherFastPath, fastContent, fastHash, view).keys()),
      ).toEqual([21, 22]);
      expect(
        lineIdsByLine(store, otherFastPath, fastContent, ["alpha", "bravo"], fastHash, view),
      ).toEqual([21, 22]);
    });
  });

  it("positionsByIdentity rejects a view whose lineCount or snapshotHash does not match the content", async () => {
    await withTempHome(async (store) => {
      const aPath = "/positions-trust.ts";
      const aContent = "alpha\nbravo\n";
      const aDescriptor = {
        path: aPath,
        snapshotHash: snapshotHashFor(aContent),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: aContent,
        lineIds: [11, 12],
      };
      upsertSnapshot(store, aDescriptor);
      const view = getSnapshotView(store, aPath, aContent)!;
      expect(Array.from(view.lineIds())).toEqual([11, 12]);
      const longer = "alpha\nbeta\ngamma\n";
      const longerMap = positionsByIdentity(store, aPath, longer, snapshotHashFor(longer), view);
      expect(longerMap.get(12)).toBeUndefined();
      const sameCount = "alpha\nbeta\n";
      const sameCountMap = positionsByIdentity(
        store,
        aPath,
        sameCount,
        snapshotHashFor(sameCount),
        view,
      );
      expect(sameCountMap.get(11)).toBe(1);
      expect(sameCountMap.get(12)).toBeUndefined();
    });
  });

  it("rejects a same-line-count view/hash minted for other content in both identity seams", async () => {
    await withTempHome(async (store) => {
      const trustPath = "/positions-stale-key.ts";
      const contentA = "alpha\nbravo\n";
      const contentB = "alpha\nbeta\n";
      const hashA = snapshotHashFor(contentA);
      upsertSnapshot(store, {
        path: trustPath,
        snapshotHash: hashA,
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: contentA,
        lineIds: [11, 12],
      });
      upsertSnapshot(store, {
        path: trustPath,
        snapshotHash: snapshotHashFor(contentB),
        lineCount: 2,
        hashes: ["CCCC", "DDDD"],
        content: contentB,
        lineIds: [55, 56],
      });
      const viewA = getSnapshotView(store, trustPath, contentA)!;
      expect(Array.from(viewA.lineIds())).toEqual([11, 12]);
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — positive control: view/hash for this content still fast-paths.
      expect(positionsByIdentity(store, trustPath, contentA, hashA, viewA).get(11)).toBe(1);
      expect(lineIdsByLine(store, trustPath, contentA, ["alpha", "bravo"], hashA, viewA)).toEqual([
        11, 12,
      ]);
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — stale key: A's view/hash presented with B's content (same line count) must fall through to B's row.
      const stalePositions = positionsByIdentity(store, trustPath, contentB, hashA, viewA);
      expect(stalePositions.get(55)).toBe(1);
      expect(stalePositions.get(56)).toBe(2);
      expect(stalePositions.get(11)).toBeUndefined();
      expect(lineIdsByLine(store, trustPath, contentB, ["alpha", "beta"], hashA, viewA)).toEqual([
        55, 56,
      ]);
    });
  });

  it("getSnapshotView refuses a malformed anchor-byte blob, deleting the row only under the delete policy (#477)", async () => {
    await withTempHome(async (store) => {
      const rowCount = () =>
        (
          store.db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?").get(path) as {
            n: number;
          }
        ).n;
      upsertSnapshot(store, descriptor);
      corruptBlob(store);
      expect(getSnapshotView(store, path, content, "keep")).toBeUndefined();
      expect(rowCount()).toBe(1);
      expect(getSnapshotView(store, path, content, "delete")).toBeUndefined();
      expect(rowCount()).toBe(0);
    });
  });
});

describe("digest provenance token (#453 round-2)", () => {
  const path = "/digest-token.ts";
  const content = "alpha\nbravo\n";
  const lines = ["alpha", "bravo"];
  const descriptor = {
    path,
    snapshotHash: snapshotHashFor(content),
    lineCount: 2,
    hashes: ["AAAA", "BBBB"],
    content,
    lines,
    lineIds: [21, 22],
  };

  it("materialize trusts alignment-branded digests without rehashing, from registry copies immune to caller mutation", async () => {
    await withTempHome(async (store) => {
      const io = snapshotIOFor(store);
      await hashesFor("alpha\nbravo\ncharlie\n", {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "bravo", "charlie"],
      });
      const result = await hashesForDetailed(content, {
        path,
        persist: false,
        snapshotIO: io,
        lines,
        snapshotHash: snapshotHashFor(content),
      });
      const alignedHashes = result.hashes;
      const expectedCanon = Uint32Array.from(result.canonHashes!);
      const expectedRaw = Uint32Array.from(result.rawHashes!);
      expect(isBrandedLineDigests(result.canonHashes!, result.rawHashes!)).toBe(true);
      expect(isBrandedLineDigests(expectedCanon, expectedRaw)).toBe(false);
      result.canonHashes![0] = 0xdead;
      result.rawHashes![0] = 0xbeef;
      const targetHash = snapshotHashFor(content);
      xxh32Calls.length = 0;
      upsertSnapshot(store, {
        path,
        snapshotHash: targetHash,
        lineCount: 2,
        hashes: alignedHashes,
        content,
        lines,
        lineIds: result.lineIds!,
        canonHashes: result.canonHashes!,
        rawHashes: result.rawHashes!,
      });
      expect(xxh32Calls).toHaveLength(0);
      const view = getSnapshotView(store, path, content)!;
      expect(view.digests().canonHashes).toEqual(expectedCanon);
      expect(view.digests().rawHashes).toEqual(expectedRaw);
    });
  });

  it("refills unbranded caller digests that disagree with the lines", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, {
        ...descriptor,
        canonHashes: Uint32Array.from([1, 2]),
        rawHashes: Uint32Array.from([3, 4]),
      });
      const view = getSnapshotView(store, path, content)!;
      expect(Array.from(view.digests().canonHashes)).toEqual(
        lines.map((line) => canonDigestU32(line)),
      );
      expect(Array.from(view.digests().rawHashes!)).toEqual(
        lines.map((line) => rawDigestU32(line)),
      );
    });
  });

  it("refuses unbranded caller digests when lines are absent and fills from content", async () => {
    await withTempHome(async (store) => {
      const { lines: _lines, ...linesAbsent } = descriptor;
      upsertSnapshot(store, {
        ...linesAbsent,
        canonHashes: Uint32Array.from([1, 2]),
        rawHashes: Uint32Array.from([3, 4]),
      });
      const view = getSnapshotView(store, path, content)!;
      expect(Array.from(view.digests().canonHashes)).toEqual(
        lines.map((line) => canonDigestU32(line)),
      );
      expect(Array.from(view.digests().rawHashes!)).toEqual(
        lines.map((line) => rawDigestU32(line)),
      );
    });
  });
});

describe("legacy raw-missing view + TurnFileState seeding (#453 round-2)", () => {
  it("seeds canon from a legacy view whose raw evidence is absent, computing raw from lines", async () => {
    const legacyLines = ["alpha", "bravo"];
    const legacyAnchors = [anchorAt(500), anchorAt(501)];
    const legacyCanon = Uint32Array.from(legacyLines, (line) => canonDigestU32(line));
    const bytes = encodeSnapshotLineageColumns(
      legacyAnchors,
      Uint32Array.from([31, 32]),
      legacyCanon,
      null,
    );
    const content = "alpha\nbravo\n";
    const viewHash = snapshotHashFor(content);
    const view = makeLoadedSnapshotViewFromRow({
      path: "/legacy-view.ts",
      snapshotId: 5,
      snapshotHash: viewHash,
      lineCount: 2,
      lineage: bytes,
    })!;
    expect(view.rawHashAt(0)).toBeNull();
    expect(view.digests().rawHashes).toBeUndefined();
    await withTempHome(async (store) => {
      const turn = new TurnFileState({
        store,
        sessionKey: "s-legacy",
        absolutePath: "/legacy-view.ts",
        content,
        lines: legacyLines,
        anchors: legacyAnchors,
        served: [],
        canonDigests: [],
        snapshotHash: viewHash,
        snapshotView: view,
      });
      expect(turn.snapshotView).toBe(view);
      expect(Array.from(turn.lineTable.digests().canonHashes)).toEqual(Array.from(legacyCanon));
      expect(Array.from(turn.lineTable.digests().rawHashes)).toEqual(
        legacyLines.map((line) => rawDigestU32(line)),
      );
      expect(turn.lineTable.anchors).toEqual(legacyAnchors);
      expect(turn.lineTable.lineIds).toEqual([31, 32]);
    });
  });

  it("does not consume a view whose digests disagree with the lines", async () => {
    const wrongLines = ["alpha", "bravo"];
    const wrongAnchors = [anchorAt(500), anchorAt(501)];
    const wrongCanon = Uint32Array.from([777, 888]);
    const wrongRaw = Uint32Array.from([999, 111]);
    const bytes = encodeSnapshotLineageColumns(
      wrongAnchors,
      Uint32Array.from([31, 32]),
      wrongCanon,
      wrongRaw,
    );
    const content = "alpha\nbravo\n";
    const view = makeLoadedSnapshotViewFromRow({
      path: "/wrong-view.ts",
      snapshotId: 6,
      snapshotHash: snapshotHashFor(content),
      lineCount: 2,
      lineage: bytes,
    })!;
    await withTempHome(async (store) => {
      const turn = new TurnFileState({
        store,
        sessionKey: "s-wrong",
        absolutePath: "/wrong-view.ts",
        content,
        lines: wrongLines,
        anchors: wrongAnchors,
        served: [],
        canonDigests: [],
        snapshotHash: snapshotHashFor(content),
        snapshotView: view,
      });
      expect(turn.snapshotView).toBeUndefined();
      expect(Array.from(turn.lineTable.digests().canonHashes)).toEqual(
        wrongLines.map((line) => canonDigestU32(line)),
      );
    });
  });

  it("retains a row-bound view whose digests equal the validated supplied digests, with one fill (#453 round-3 follow-up)", async () => {
    const bothLines = ["alpha", "bravo"];
    const bothAnchors = [anchorAt(500), anchorAt(501)];
    const bothCanon = Uint32Array.from(bothLines, (line) => canonDigestU32(line));
    const bothRaw = Uint32Array.from(bothLines, (line) => rawDigestU32(line));
    const bytes = encodeSnapshotLineageColumns(
      bothAnchors,
      Uint32Array.from([31, 32]),
      bothCanon,
      bothRaw,
    );
    const content = "alpha\nbravo\n";
    const view = makeLoadedSnapshotViewFromRow({
      path: "/both-digests.ts",
      snapshotId: 9,
      snapshotHash: snapshotHashFor(content),
      lineCount: 2,
      lineage: bytes,
    })!;
    const suppliedCanon = Uint32Array.from(view.digests().canonHashes);
    const suppliedRaw = Uint32Array.from(view.digests().rawHashes!);
    await withTempHome(async (store) => {
      xxh32Calls.length = 0;
      const turn = new TurnFileState({
        store,
        sessionKey: "s-both",
        absolutePath: "/both-digests.ts",
        content,
        lines: bothLines,
        anchors: bothAnchors,
        served: [],
        canonDigests: [],
        snapshotHash: snapshotHashFor(content),
        snapshotView: view,
        canonHashes: suppliedCanon,
        rawHashes: suppliedRaw,
      });
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — one validation fill (one xxh32 per line) bounds both the supplied seed and the retained view.
      expect(xxh32Calls.length).toBeLessThanOrEqual(bothLines.length + 1);
      expect(turn.snapshotView).toBe(view);
      expect(Array.from(turn.lineTable.digests().canonHashes)).toEqual(Array.from(bothCanon));
      expect(Array.from(turn.lineTable.digests().rawHashes)).toEqual(Array.from(bothRaw));
      expect(turn.lineTable.lineIds).toEqual([31, 32]);
    });
  });

  it("drops supplied turn digests that disagree with the lines instead of seeding them", async () => {
    const content = "alpha\nbravo\n";
    await withTempHome(async (store) => {
      const turn = new TurnFileState({
        store,
        sessionKey: "s-supplied",
        absolutePath: "/supplied-digests.ts",
        content,
        lines: ["alpha", "bravo"],
        anchors: [anchorAt(500), anchorAt(501)],
        served: [],
        canonDigests: [],
        snapshotHash: snapshotHashFor(content),
        canonHashes: Uint32Array.from([1, 2]),
        rawHashes: Uint32Array.from([3, 4]),
      });
      expect(Array.from(turn.lineTable.digests().canonHashes)).toEqual([
        canonDigestU32("alpha"),
        canonDigestU32("bravo"),
      ]);
      expect(Array.from(turn.lineTable.digests().rawHashes)).toEqual([
        rawDigestU32("alpha"),
        rawDigestU32("bravo"),
      ]);
    });
  });
});

describe("edit-load readNormFile checksum bound (#453 round-2)", () => {
  it("bounds checksum work on a warm edit load: mint plus verification (#453 round-3)", async () => {
    await withTempHome(async (store) => {
      const filePath = join(process.env.HOME!, "edit-load-453.txt");
      await writeFile(filePath, "alpha\nbravo\n");
      const first = await readNormFile(filePath, join(process.env.HOME!, ""), { store });
      expect(first.fileHashes).toHaveLength(2);
      checksumCalls.length = 0;
      const second = await readNormFile(filePath, join(process.env.HOME!, ""), { store });
      expect(second.fileHashes).toEqual(first.fileHashes);
      expect(second.snapshotView).toBeDefined();
      expect(checksumCalls.length).toBeLessThanOrEqual(2);
    });
  });

  it("bounds a warm edit load to the loader mint alone, lookup verified by holder token (#453 round-3 follow-up)", async () => {
    await withTempHome(async (store) => {
      const filePath = join(process.env.HOME!, "edit-load-token-453.txt");
      await writeFile(filePath, "alpha\nbravo\n");
      await readNormFile(filePath, join(process.env.HOME!, ""), { store });
      checksumCalls.length = 0;
      const warm = await readNormFile(filePath, join(process.env.HOME!, ""), { store });
      expect(warm.snapshotView).toBeDefined();
      expect(checksumCalls.length).toBeLessThanOrEqual(1);
    });
  });
});

describe("alignToLatestLineage all-paired contiguous fast path (#480 shortcut d)", () => {
  it("keeps paired anchors/lineIds, retires nothing, and allocates the insertion fresh outside paired+blocked anchors", async () => {
    const prevLines = ["alpha", "beta", "gamma"];
    const anchors = [anchorAt(2000), anchorAt(2001), anchorAt(2002)];
    const ids = [11, 22, 33];
    const io: HashSnapshotIO = {
      get: async () => undefined,
      upsert: async () => {},
      latestLineage: async () =>
        prevLines.map((line, i) => ({
          lineNumber: i + 1,
          lineId: ids[i]!,
          anchor: anchors[i]!,
          canonHash: canonDigestU32(line),
          rawHash: rawDigestU32(line),
        })),
    };
    const contentLines = ["alpha", "inserted", "beta", "gamma"];
    const result = await hashesForDetailed(`${contentLines.join("\n")}\n`, {
      path: "/align-fast.ts",
      persist: false,
      snapshotIO: io,
      lines: contentLines,
      blockedHashes: new Set([anchorAt(2001)]),
    });
    expect(result.hashes[0]).toBe(anchors[0]);
    expect(result.hashes[2]).toBe(anchors[1]);
    expect(result.hashes[3]).toBe(anchors[2]);
    expect(result.lineIds).toEqual([11, null, 22, 33]);
    expect(result.retiredHashes).toEqual([]);
    expect(new Set(result.hashes).size).toBe(4);
    expect(result.canonHashes).toEqual(
      Uint32Array.from(contentLines, (line) => canonDigestU32(line)),
    );
    expect(result.rawHashes).toEqual(Uint32Array.from(contentLines, (line) => rawDigestU32(line)));
  });
});
