/**
 * Ticket #407: working-buffer line identity setup reads only `(line_number, line_id)` from a
 * committed snapshot and builds the by-line identity array directly. These cases pin the two source
 * paths the seam serves: the committed snapshot cache hit (duplicate lines keep their lineage
 * identities, not content order) and the cache-miss pairing fallback preview/no-persist uses.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { loadHashStore, type HashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { contentChecksum } from "../../src/hashline/hasher.js";
import { leaseSpanSource } from "../../src/mutation-engine/edit-source.js";
import {
  lineIdsByLine,
  positionsByIdentity,
  snapshotHashFor,
  snapshotIOFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { splitLines } from "../../src/utils.js";
import { withTempDir } from "../support/fixtures.js";
import { snapshotLineageRows } from "../support/lineage-fixture";

const PATH = "/line-identities/working.ts";

beforeAll(async () => {
  await initHasher();
});

function commit(store: HashStore, content: string, lineIds: (number | null)[]): void {
  const lineCount = splitLines(content).length;
  upsertSnapshot(store, {
    path: PATH,
    snapshotHash: snapshotHashFor(content),
    lineCount,
    hashes: Array.from({ length: lineCount }, () => "AAAA"),
    content,
    lineIds,
  });
}

function lineageIds(store: HashStore, path = PATH): number[] {
  const snapshots = store.db
    .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? ORDER BY snapshot_id ASC")
    .all(path) as unknown as { snapshot_id: number }[];
  return snapshots.flatMap((snapshot) =>
    snapshotLineageRows(store.db, snapshot.snapshot_id).map((row) => row.lineId),
  );
}

describe("line identities by line (ticket #407)", () => {
  it("reads a committed snapshot's duplicate-line identities in line order", async () => {
    await withTempDir("line-ids-cache-hit-", async () => {
      const store = await loadHashStore();
      const content = "same\nsame\nother\n";
      commit(store, content, [12, 4, 9]);

      expect(lineIdsByLine(store, PATH, content)).toEqual([12, 4, 9]);
      const positions = positionsByIdentity(store, PATH, content);
      expect(positions.get(12)).toBe(1);
      expect(positions.get(4)).toBe(2);
      expect(positions.get(9)).toBe(3);
    });
  });

  it("falls back to pairing on a cache miss and leaves lines the snapshot never named null", async () => {
    await withTempDir("line-ids-cache-miss-", async () => {
      const store = await loadHashStore();
      commit(store, "alpha\nbeta\n", [7, 8]);

      const preview = "alpha\ninserted\nbeta\n";
      expect(lineIdsByLine(store, PATH, preview)).toEqual([7, null, 8]);
      const positions = positionsByIdentity(store, PATH, preview);
      expect(positions.get(7)).toBe(1);
      expect(positions.get(8)).toBe(3);
    });
  });

  it("carries duplicate identities ordinally on a cache miss without a committed preview row", async () => {
    await withTempDir("line-ids-cache-miss-dup-", async () => {
      const store = await loadHashStore();
      commit(store, "same\nsame\n", [1, 2]);

      const preview = "same\nsame\nsame\n";
      expect(lineIdsByLine(store, PATH, preview)).toEqual([1, 2, null]);
      const positions = positionsByIdentity(store, PATH, preview);
      expect(positions.get(1)).toBe(1);
      expect(positions.get(2)).toBe(2);
      expect(positions.size).toBe(2);
    });
  });

  it("returns all-null identities and no positions when the path has no committed lineage", async () => {
    await withTempDir("line-ids-no-prior-", async () => {
      const store = await loadHashStore();
      expect(lineIdsByLine(store, PATH, "alone\n")).toEqual([null]);
      expect(positionsByIdentity(store, PATH, "alone\n").size).toBe(0);
    });
  });

  it("resolves a preview lease source from the pairing fallback without writing lineage", async () => {
    await withTempDir("line-ids-preview-lease-", async () => {
      const store = await loadHashStore();
      commit(store, "same\nsame\n", [1, 2]);
      const before = lineageIds(store);

      const source = leaseSpanSource({
        store,
        sessionKey: "preview-session",
        absolutePath: PATH,
        content: "same\nsame\nsame\n",
      });

      expect(source.rebasedLineOf(1)).toBe(1);
      expect(source.rebasedLineOf(2)).toBe(2);
      expect(source.rebasedLineOf(3)).toBeUndefined();
      expect(lineageIds(store)).toEqual(before);
    });
  });

  it("persists caller-supplied alignment line ids through the snapshot IO seam", async () => {
    const path = "/line-identities/io-seam.ts";
    const content = "io\nio\n";
    await withTempDir("line-ids-io-lineids-", async () => {
      const store = await loadHashStore();
      await snapshotIOFor(store).upsert(
        path,
        contentChecksum(content),
        2,
        ["AAAA", "BBBB"],
        content,
        {},
        [12, 4],
      );
      expect(lineageIds(store, path)).toEqual([12, 4]);
      expect(lineIdsByLine(store, path, content)).toEqual([12, 4]);
    });
  });
});
