/**
 * #453: LoadedSnapshotView immutability/lazy decode, LineTable splice-carried digests+lineage,
 * sparse used-anchor accounting, single-checksum hashesFor threading, and the no-lease
 * cache-hit upsert skip (with the validating path preserved when lease work is owed).
 */
import { mkdtemp, rm } from "node:fs/promises";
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
  SPARSE_USED_THRESHOLD,
  canonDigestU32,
  canonicalAnchorPath,
  cloneAnchorUsedBits,
  defaultHashIdentity,
  markAnchorUsedBit,
  newAnchorUsedBits,
  newSparseAnchorUsedBits,
  rawDigestU32,
} from "../../src/hashline/hash-identity.js";
import { xxh32 } from "../../src/hashline/hasher.js";
import { LineTable } from "../../src/hashline/line-table.js";
import {
  encodeSnapshotLineageColumns,
  loadedSnapshotViewFromBlob,
} from "../../src/snapshot-lineage.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import {
  getSnapshot,
  getSnapshotView,
  positionsByIdentity,
  snapshotHashFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { snapshotIOFor } from "../../src/snapshot-store";
import { getWritableTempRoot } from "../support/fixtures.js";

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

describe("sparse used-anchor accounting (#453)", () => {
  it("starts sparse with the digit reservation counted, clones independently", () => {
    const used = newAnchorUsedBits() as unknown as {
      sparse?: Set<number>;
      count: number;
      bits: Uint32Array;
    };
    expect(used.sparse).toBeInstanceOf(Set);
    expect(used.bits).toHaveLength(0);
    const before = used.count;
    markAnchorUsedBit(used, "1234");
    expect(used.count).toBe(before);
    const idx = markAnchorUsedBit(used, anchorAt(123_456));
    expect(used.count).toBe(before + 1);
    expect(used.sparse!.has(idx)).toBe(true);

    const clone = cloneAnchorUsedBits(used) as unknown as { sparse?: Set<number> };
    markAnchorUsedBit(clone as never, anchorAt(654_321));
    expect(used.sparse!.has(654_321)).toBe(false);
  });

  it("promotes to the full bitset past the threshold and keeps allocating", () => {
    const used = newAnchorUsedBits() as unknown as {
      sparse?: Set<number> | undefined;
      count: number;
      bits: Uint32Array;
    };
    let index = 200_000;
    while (used.sparse !== undefined) {
      markAnchorUsedBit(used, anchorAt(index++));
      if (index > 200_000 + SPARSE_USED_THRESHOLD + 5_000) break;
    }
    expect(used.sparse).toBeUndefined();
    expect(used.bits.length).toBeGreaterThan(0);
    expect((used.bits[200_000 >>> 5]! >>> (200_000 & 31)) & 1).toBe(1);
    expect((used.bits[260_000 >>> 5]! >>> (260_000 & 31)) & 1).toBe(1);
    const countBefore = used.count;
    const again = markAnchorUsedBit(used, anchorAt(200_000));
    expect(used.count).toBe(countBefore);
    expect(again).toBe(200_000);
  });
  it("cold expected-size constructor starts dense; the sparse constructor never does (#453 round-1 P1 scoping)", () => {
    const used = newAnchorUsedBits(BITSET_MIN_EXPECTED_USED + 1) as unknown as {
      sparse?: Set<number> | undefined;
      bits: Uint32Array;
    };
    expect(used.sparse).toBeUndefined();
    expect(used.bits.length).toBeGreaterThan(0);
    const small = newAnchorUsedBits() as unknown as { sparse?: Set<number> };
    expect(small.sparse).toBeInstanceOf(Set);
    const sparse = newSparseAnchorUsedBits() as unknown as {
      sparse?: Set<number>;
      bits: Uint32Array;
    };
    expect(sparse.sparse).toBeInstanceOf(Set);
    expect(sparse.bits).toHaveLength(0);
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
    const used = (result as unknown as { usedBits: { sparse?: Set<number>; bits: Uint32Array } })
      .usedBits;
    expect(used.sparse).toBeInstanceOf(Set);
    expect(used.bits).toHaveLength(0);
    expect(result.anchors).toHaveLength(30_000);
    expect(result.lines[14_999]).toBe("changed");
    expect(result.anchors[0]).toBe(anchors[0]);
    expect(result.anchors[29_999]).toBe(anchors[29_999]);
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
  it("computes contentChecksum zero times with a precomputed snapshotHash on a warm hit", async () => {
    await withTempHome(async (store) => {
      const path = "/checksum-thread.ts";
      const content = "alpha\nbeta\n";
      const io = snapshotIOFor(store);
      const warm = await defaultHashIdentity.hashesFor(content, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      const precomputed = snapshotHashFor(content);
      checksumCalls.length = 0;

      const viewOut: { view?: import("../../src/snapshot-lineage.js").LoadedSnapshotView } = {};
      const digestsOut: { canonHashes?: Uint32Array; rawHashes?: Uint32Array } = {};
      const hit = await defaultHashIdentity.hashesFor(content, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
        snapshotHash: precomputed,
        snapshotViewOut: viewOut,
        digestsOut,
      });
      expect(hit).toEqual(warm);
      expect(checksumCalls).toHaveLength(0);
      expect(viewOut.view).toBeDefined();
      expect(viewOut.view!.anchors()).toEqual(warm);
      expect(digestsOut.canonHashes).toEqual(
        Uint32Array.from(["alpha", "beta"], (line) => canonDigestU32(line)),
      );
    });
  });
  it("threads a precomputed hash on a checksum miss (alignment) with zero checksum calls and aligned lineIds out", async () => {
    await withTempHome(async (store) => {
      const path = "/miss-thread.ts";
      const io = snapshotIOFor(store);
      await defaultHashIdentity.hashesFor("alpha\nbeta\n", {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      const drifted = "alpha\nbravo\ncharlie\n";
      const precomputed = snapshotHashFor(drifted);
      checksumCalls.length = 0;
      const lineIdsOut: { lineIds?: (number | null)[] } = {};
      const digestsOut: { canonHashes?: Uint32Array; rawHashes?: Uint32Array } = {};
      const hit = await defaultHashIdentity.hashesFor(drifted, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "bravo", "charlie"],
        snapshotHash: precomputed,
        digestsOut,
        lineIdsOut,
      });
      expect(hit).toHaveLength(3);
      expect(checksumCalls).toHaveLength(0);
      expect(lineIdsOut.lineIds).toHaveLength(3);
      expect(lineIdsOut.lineIds![0]).not.toBeNull();
      expect(digestsOut.canonHashes).toHaveLength(3);
    });
  });

  it("rejects malformed precomputed hashes and recomputes instead of trusting them", async () => {
    await withTempHome(async (store) => {
      const path = "/malformed-hash.ts";
      const content = "alpha\nbeta\n";
      const io = snapshotIOFor(store);
      const warm = await defaultHashIdentity.hashesFor(content, {
        path,
        persist: true,
        snapshotIO: io,
        lines: ["alpha", "beta"],
      });
      for (const malformed of ["4:2:", "4:2:a:b", "9:2:abc", "4:9:abc"]) {
        checksumCalls.length = 0;
        const hit = await defaultHashIdentity.hashesFor(content, {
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

  function blobOf(store: Awaited<ReturnType<typeof loadHashStore>>): Uint8Array {
    const row = store.db
      .prepare("SELECT lineage FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
      .get(path, descriptor.snapshotHash) as { lineage: Uint8Array };
    return Uint8Array.from(row.lineage);
  }

  function corruptBlob(store: Awaited<ReturnType<typeof loadHashStore>>): Uint8Array {
    const corrupted = blobOf(store);
    corrupted[12] = 0x01;
    store.db.prepare("UPDATE file_snapshots SET lineage = ? WHERE path = ?").run(corrupted, path);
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

  it("retired-only leases + validated view + retireLeases skips cleanly, blob unchanged", async () => {
    await withTempHome(async (store) => {
      upsertSnapshot(store, descriptor);
      const view = getSnapshotView(store, path, content)!;
      insertLease(store, { lineId: 9996, retired: true });
      const before = blobOf(store);
      upsertSnapshot(store, { ...descriptor, snapshotView: view }, { retireLeases: true });
      expect(blobOf(store)).toEqual(before);
      expect(leaseRetiredAt(store, 9996)).not.toBeNull();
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
});
