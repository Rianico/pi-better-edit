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
  return {
    ...actual,
    __checksumCalls: calls,
    contentChecksum: (content: string): string => {
      calls.push(content);
      return actual.contentChecksum(content);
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
  rawDigestU32,
} from "../../src/hashline/hash-identity.js";
import { xxh32 } from "../../src/hashline/hasher.js";
import { LineTable } from "../../src/hashline/line-table.js";
import {
  encodeSnapshotLineageColumns,
  loadedSnapshotViewFromBlob,
  snapshotViewInternalBytes,
} from "../../src/snapshot-lineage.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import {
  getSnapshot,
  getSnapshotView,
  snapshotHashFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { snapshotIOFor } from "../../src/snapshot-store";
import { getWritableTempRoot } from "../support/fixtures.js";

const checksumCalls = (hasher as unknown as { __checksumCalls: string[] }).__checksumCalls;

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
    expect(snapshotViewInternalBytes(view!)).toBeDefined();
    expect(() => view!.anchorAt(2)).toThrow("out of range");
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

describe("LineTable splice carries digests + lineage (#453)", () => {
  it("hashes only the inserted line and splices packed records byte-wise", () => {
    const path = "/abs/test/splice-453.ts";
    const lines = ["one", "two", "three", "four", "five"];
    const anchors = [500, 501, 502, 503, 504].map(anchorAt);
    const ids = [10, 11, 12, 13, 14];
    const canon = Uint32Array.from(lines, (line) => canonDigestU32(line));
    const raw = Uint32Array.from(lines, (line) => rawDigestU32(line));
    const lineage = encodeSnapshotLineageColumns(anchors, Uint32Array.from(ids), canon, raw);
    const table = LineTable.fromLines({
      content: `${lines.join("\n")}\n`,
      lines,
      anchors,
      lineIds: ids,
      canonHashes: canon,
      rawHashes: raw,
      lineageBytes: lineage,
    });
    const result = table.splice({
      content: "one\ntwo\nchanged\nfour\nfive\n",
      spans: [{ startLine: 3, endLine: 3, lines: ["changed"] }],
      pathSeed: xxh32(canonicalAnchorPath(path)),
    });

    expect(Array.from(result.digests().canonHashes)).toEqual(
      result.lines.map((line) => canonDigestU32(line)),
    );
    expect(Array.from(result.digests().rawHashes)).toEqual(
      result.lines.map((line) => rawDigestU32(line)),
    );
    const spliced = loadedSnapshotViewFromBlob(result.lineageBytes(), 5, {
      snapshotId: 99,
      snapshotHash: "h",
    })!;
    expect(spliced.lineIdAt(0)).toBe(10);
    expect(spliced.anchorAt(0)).toBe(anchors[0]);
    expect(spliced.lineIdAt(4)).toBe(14);
    expect(spliced.anchorAt(4)).toBe(anchors[4]);
    expect(spliced.anchorAt(2)).toBe(result.anchors[2]);
    expect(spliced.canonHashAt(2)).toBe(canonDigestU32("changed"));
    expect(spliced.lineIdAt(2)).toBe(0);

    const identified = result.withIdentity(result.anchors, [10, 11, 99, 13, 14]);
    const patched = loadedSnapshotViewFromBlob(identified.lineageBytes(), 5, {
      snapshotId: 99,
      snapshotHash: "h",
    })!;
    expect(patched.lineIdAt(2)).toBe(99);
  });

  it("drops mis-sized digest/lineage seeds instead of trusting them", () => {
    const table = LineTable.fromLines({
      content: "alpha\n",
      lines: ["alpha"],
      anchors: [anchorAt(500)],
      canonHashes: new Uint32Array(3),
      rawHashes: new Uint32Array(3),
      lineageBytes: new Uint8Array(48),
    });
    expect(table.lineageBytes()).toBeUndefined();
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
    const again = markAnchorUsedBit(used, anchorAt(200_000));
    expect(again).toBe(200_000);
  });
  it("starts as the full bitset when the expected used count is large", () => {
    const used = newAnchorUsedBits(BITSET_MIN_EXPECTED_USED + 1) as unknown as {
      sparse?: Set<number> | undefined;
      bits: Uint32Array;
    };
    expect(used.sparse).toBeUndefined();
    expect(used.bits.length).toBeGreaterThan(0);
    const small = newAnchorUsedBits() as unknown as { sparse?: Set<number> };
    expect(small.sparse).toBeInstanceOf(Set);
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
});

describe("clean-hit upsert skip (#453)", () => {
  it("skips BLOB re-validation with no leases owed, and validates when lease work is owed", async () => {
    await withTempHome(async (store) => {
      const path = "/clean-hit-skip.ts";
      const content = "alpha\nbravo\n";
      const descriptor = {
        path,
        snapshotHash: snapshotHashFor(content),
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content,
      };
      upsertSnapshot(store, descriptor);
      const blobOf = (): Uint8Array => {
        const row = store.db
          .prepare("SELECT lineage FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
          .get(path, descriptor.snapshotHash) as { lineage: Uint8Array };
        return Uint8Array.from(row.lineage);
      };
      const corrupted = blobOf();
      corrupted[12] = 0x01;
      store.db.prepare("UPDATE file_snapshots SET lineage = ? WHERE path = ?").run(corrupted, path);

      upsertSnapshot(store, descriptor, { retireLeases: true });
      expect(blobOf()).toEqual(corrupted);

      upsertSnapshot(store, descriptor, {
        retireLeases: true,
        leases: { sessionKey: "s-skip", rows: [] },
      });
      expect(getSnapshot(store, path, content)).toEqual(["AAAA", "BBBB"]);
      expect(getSnapshotView(store, path, content)?.anchors()).toEqual(["AAAA", "BBBB"]);
    });
  });
});
