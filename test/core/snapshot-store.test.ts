import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store";
import {
  getSnapshot,
  upsertSnapshot,
  upsertSnapshotFor,
  snapshotHashFor,
  pruneMissing,
  latestLineageFor,
} from "../../src/snapshot-store";
import { upsertUndo, getUndoEntry } from "../../src/undo-store";
import { initHasher, contentChecksum, xxh32 } from "../../src/hashline/hasher.js";
import { canon } from "../../src/hashline/canon-epoch.js";
import { contentOnlyHashes, lineHashes } from "../../src/hashline/anchor-allocator.js";
import { splitLines } from "../../src/utils";
import { getWritableTempRoot } from "../support/fixtures";
import {
  fixtureLineageFromAnchors,
  snapshotLineageRowsByPathHash,
  updateSnapshotLineage,
} from "../support/lineage-fixture";

const SESSION = "fixture-session";

let tmpHome: string;
beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  tmpHome = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-snapshot-test-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run(tmpHome);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(tmpHome, { recursive: true, force: true });
  }
}

function stateHome(home: string): string {
  return join(home, ".local", "state", "pi-better-edit");
}

function sqlitePath(home: string): string {
  return join(stateHome(home), "hash-store.sqlite");
}

function openRaw(home: string): DatabaseSync {
  return new DatabaseSync(sqlitePath(home), { defensive: false } as any);
}

function put(store: HashStore, path: string, content: string, hashes: string[]): void {
  upsertSnapshot(store, {
    path,
    snapshotHash: snapshotHashFor(content),
    lineCount: splitLines(content).length,
    hashes,
    content,
  });
}

interface SnapshotRow {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
  committed: number;
}

interface LineageRow {
  line_number: number;
  line_id: number;
  canon_hash: string;
  anchor: string;
}

function snapshotRows(db: DatabaseSync, path: string): SnapshotRow[] {
  return db
    .prepare(
      "SELECT snapshot_id, snapshot_hash, line_count, committed FROM file_snapshots " +
        "WHERE path = ? ORDER BY snapshot_id ASC",
    )
    .all(path) as unknown as SnapshotRow[];
}

function counterRows(db: DatabaseSync, path: string): { next_id: number }[] {
  return db.prepare("SELECT next_id FROM line_id_counters WHERE path = ?").all(path) as unknown as {
    next_id: number;
  }[];
}

function lineageRows(db: DatabaseSync, path: string, snapshotHash: string): LineageRow[] {
  return snapshotLineageRowsByPathHash(db, path, snapshotHash).map((row) => ({
    line_number: row.lineNumber,
    line_id: row.lineId,
    canon_hash: String(row.canonHash),
    anchor: row.anchor,
  }));
}

function nextId(db: DatabaseSync, path: string): number | undefined {
  const row = db.prepare("SELECT next_id FROM line_id_counters WHERE path = ?").get(path) as
    | { next_id: number }
    | undefined;
  return row?.next_id;
}

function canonHashOf(line: string): string {
  return String(xxh32(canon(line)));
}

function standardizedHash(content: string): string {
  return snapshotHashFor(content);
}

describe("snapshot-store — normalized CAS snapshot get / upsert", () => {
  it("misses a version-2 snapshot key after the file-scoped derivation bump", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = "hello\nworld\n";
      const hashes = ["aB33", "xY77"];
      upsertSnapshot(store, {
        path: "/path/to/file.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 2,
        hashes,
        content,
      });
      // Ref: docs/adr/0013-anchor-identity-derives-from-raw-bytes.md — plant the version-2 key by renaming after a current-epoch commit; upsertSnapshot now rejects foreign-epoch hashes.
      store.db
        .prepare("UPDATE file_snapshots SET snapshot_hash = ? WHERE path = ?")
        .run(`2:${contentChecksum(content)}`, "/path/to/file.ts");
      expect(getSnapshot(store, "/path/to/file.ts", content)).toBeUndefined();
    });
  });
  it("round-trips a snapshot through file_snapshots and line_lineage", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const content = "hello\nworld\n";
      const hashes = ["aB33", "xY77"];
      put(store, "/path/to/file.ts", content, hashes);

      expect(getSnapshot(store, "/path/to/file.ts", content)).toEqual(hashes);

      const db = openRaw(home);
      try {
        const snapshots = snapshotRows(db, "/path/to/file.ts");
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.snapshot_hash).toBe(standardizedHash(content));
        expect(snapshots[0]!.line_count).toBe(2);
        expect(snapshots[0]!.committed).toBe(1);

        const lineage = lineageRows(db, "/path/to/file.ts", snapshots[0]!.snapshot_hash);
        expect(lineage.map((row) => row.anchor)).toEqual(hashes);
        expect(lineage.map((row) => row.line_number)).toEqual([1, 2]);
        expect(lineage.map((row) => row.line_id)).toEqual([1, 2]);
        expect(lineage.map((row) => row.canon_hash)).toEqual([
          canonHashOf("hello"),
          canonHashOf("world"),
        ]);
        expect(nextId(db, "/path/to/file.ts")).toBe(3);
      } finally {
        db.close();
      }
    });
  });

  // Ref: https://github.com/Rianico/pi-better-edit/issues/392
  it("writes a 1,200-line lineage across three insert chunks in line order", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const count = 1_200;
      const lines = Array.from({ length: count }, (_, index) => `row ${index + 1}`);
      const content = lines.join("\n") + "\n";
      const hashes = lines.map((_, index) => String(index).padStart(4, "0"));
      put(store, "/chunked.ts", content, hashes);

      const db = openRaw(home);
      try {
        const snapshots = snapshotRows(db, "/chunked.ts");
        expect(snapshots).toHaveLength(1);
        const lineage = lineageRows(db, "/chunked.ts", snapshots[0]!.snapshot_hash);
        expect(lineage).toHaveLength(count);
        expect(lineage.map((row) => row.line_number)).toEqual(
          Array.from({ length: count }, (_, index) => index + 1),
        );
        expect(lineage.map((row) => row.anchor)).toEqual(hashes);
        expect(lineage[0]!.line_id).toBe(1);
        expect(lineage.at(-1)!.line_id).toBe(count);
      } finally {
        db.close();
      }
    });
  });

  it("accepts one cohesive descriptor on both upsert seams", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const content = "alpha\nbravo\n";
      const hashes = ["aB33", "xY77"];
      upsertSnapshot(store, {
        path: "/descriptor.ts",
        snapshotHash: standardizedHash(content),
        lineCount: 2,
        hashes,
        content,
      });
      expect(getSnapshot(store, "/descriptor.ts", content)).toEqual(hashes);

      const other = "charlie\n";
      await upsertSnapshotFor({
        path: "/descriptor-async.ts",
        snapshotHash: snapshotHashFor(other),
        lineCount: 1,
        hashes: ["zZ99"],
        content: other,
      });
      expect(getSnapshot(store, "/descriptor-async.ts", other)).toEqual(["zZ99"]);

      const db = openRaw(home);
      try {
        expect(snapshotRows(db, "/descriptor.ts")[0]!.snapshot_hash).toBe(
          standardizedHash(content),
        );
        expect(snapshotRows(db, "/descriptor-async.ts")[0]!.snapshot_hash).toBe(
          snapshotHashFor(other),
        );
      } finally {
        db.close();
      }
    });
  });

  it("returns undefined on a checksum miss and allocates zero line ids", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/p.ts", "aaa\nbbb\n", ["aB33", "xY77"]);

      expect(getSnapshot(store, "/p.ts", "aaa\nbbb\n")).toEqual(["aB33", "xY77"]);

      const db = openRaw(home);
      const before = nextId(db, "/p.ts");
      db.close();

      expect(getSnapshot(store, "/p.ts", "aaa\nBBB\n")).toBeUndefined();

      const after = openRaw(home);
      expect(nextId(after, "/p.ts")).toBe(before);
      after.close();
    });
  });

  it("keeps each committed version addressable and inherits surviving line_ids", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const first = "one\ntwo\nthree\n";
      const second = "one\ntwo\n";
      put(store, "/p.ts", first, ["1111", "2222", "3333"]);
      put(store, "/p.ts", second, ["1111", "2222"]);

      const db = openRaw(home);
      try {
        const snapshots = snapshotRows(db, "/p.ts");
        expect(snapshots.map((row) => row.snapshot_hash)).toEqual([
          standardizedHash(first),
          standardizedHash(second),
        ]);
        const firstBlock = lineageRows(db, "/p.ts", standardizedHash(first)).map((r) => r.line_id);
        const secondBlock = lineageRows(db, "/p.ts", standardizedHash(second)).map(
          (r) => r.line_id,
        );
        expect(firstBlock).toEqual([1, 2, 3]);
        expect(secondBlock).toEqual([1, 2]);
        expect(nextId(db, "/p.ts")).toBe(4);

        expect(getSnapshot(store, "/p.ts", first)).toEqual(["1111", "2222", "3333"]);
        expect(getSnapshot(store, "/p.ts", second)).toEqual(["1111", "2222"]);
        expect(getSnapshot(store, "/p.ts", "one\n")).toBeUndefined();
      } finally {
        db.close();
      }
    });
  });

  it("keeps allocations strictly monotonic without rewinding across many versions", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const counters: number[] = [];
      for (let i = 0; i < 5; i++) {
        // Ref: docs/spec/content-addressed-line-identity-mvcc.md — each version's first line is unique, so the growth is a genuine insertion; a homogeneous run inherits its line_ids ordinally and would hold the counter steady.
        const content = `v${i}\n` + "line\n".repeat(i);
        put(store, "/grow.ts", content, contentOnlyHashes(content));
        const db = openRaw(home);
        counters.push(nextId(db, "/grow.ts")!);
        db.close();
      }
      for (let i = 1; i < counters.length; i++) {
        expect(counters[i]).toBeGreaterThan(counters[i - 1]!);
      }

      const db = openRaw(home);
      const blocks = snapshotRows(db, "/grow.ts").map((row) =>
        lineageRows(db, "/grow.ts", row.snapshot_hash).map((r) => r.line_id),
      );
      db.close();
      for (let i = 1; i < blocks.length; i++) {
        expect(blocks[i]!.length).toBeGreaterThan(0);
        expect(Math.min(...blocks[i]!)).toBeGreaterThan(Math.max(...blocks[i - 1]!));
      }
    });
  });

  it("allocates an independent monotonic block per path", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/a.ts", "a1\na2\n", ["A1AA", "A2AA"]);
      put(store, "/b.ts", "b1\n", ["B1BB"]);
      put(store, "/a.ts", "a3\n", ["A3AA"]);

      const db = openRaw(home);
      try {
        expect(nextId(db, "/a.ts")).toBe(4);
        expect(nextId(db, "/b.ts")).toBe(2);
        expect(
          lineageRows(db, "/a.ts", standardizedHash("a3\n")).map((row) => row.line_id),
        ).toEqual([3]);
      } finally {
        db.close();
      }
    });
  });

  it("returns persisted anchors verbatim instead of recomputing them", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = "x\n";
      put(store, "/p.ts", content, ["zZ99"]);

      expect(contentOnlyHashes(content)).not.toEqual(["zZ99"]);
      expect(getSnapshot(store, "/p.ts", content)).toEqual(["zZ99"]);
    });
  });

  it("returns byte-identical anchor arrays on re-reads of unchanged content", async () => {
    await withTempHome(async () => {
      const content = "alpha\nbeta\ngamma\n";
      const first = await lineHashes(content, "/stable.ts");
      const second = await lineHashes(content, "/stable.ts");
      expect(second).toEqual(first);
    });
  });

  it("pre-allocates zero ids when the same content is upserted again", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const content = "same\n";
      put(store, "/p.ts", content, ["AAAA"]);
      const db = openRaw(home);
      const before = nextId(db, "/p.ts");
      const beforeRows = snapshotRows(db, "/p.ts").length;
      db.close();

      put(store, "/p.ts", content, ["AAAA"]);

      const after = openRaw(home);
      expect(nextId(after, "/p.ts")).toBe(before);
      expect(snapshotRows(after, "/p.ts").length).toBe(beforeRows);
      after.close();
      expect(getSnapshot(store, "/p.ts", content)).toEqual(["AAAA"]);
    });
  });

  it("returns undefined when the latest snapshot has an empty lineage", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertSnapshot(store, {
        path: "/empty.ts",
        snapshotHash: standardizedHash(""),
        lineCount: 0,
        hashes: [],
        content: "",
      });

      expect(latestLineageFor(store, "/empty.ts")).toBeUndefined();
      expect(latestLineageFor(store, "/missing.ts")).toBeUndefined();
    });
  });

  it("fails closed and rolls back on fresh-insert alignment mismatches", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const content = "alpha\nbravo\n";
      expect(() =>
        upsertSnapshot(store, {
          path: "/mismatch-hash.ts",
          snapshotHash: standardizedHash(content),
          lineCount: 2,
          hashes: ["AAAA"],
          content,
        }),
      ).toThrow(/E_INTERNAL_INVARIANT/);
      expect(() =>
        upsertSnapshot(store, {
          path: "/mismatch-lines.ts",
          snapshotHash: standardizedHash(content),
          lineCount: 2,
          hashes: ["AAAA", "BBBB"],
          content,
          lines: ["alpha"],
        }),
      ).toThrow(/E_INTERNAL_INVARIANT/);

      expect(() =>
        upsertSnapshot(store, {
          path: "/mismatch-linecount.ts",
          snapshotHash: standardizedHash(content),
          lineCount: 3,
          hashes: ["AAAA", "BBBB"],
          content,
          lines: ["alpha", "bravo"],
        }),
      ).toThrow(/E_INTERNAL_INVARIANT/);
      const db = openRaw(home);
      try {
        expect(snapshotRows(db, "/mismatch-hash.ts")).toHaveLength(0);
        expect(snapshotRows(db, "/mismatch-lines.ts")).toHaveLength(0);

        expect(snapshotRows(db, "/mismatch-linecount.ts")).toHaveLength(0);
        expect(nextId(db, "/mismatch-hash.ts")).toBeUndefined();
        expect(nextId(db, "/mismatch-lines.ts")).toBeUndefined();

        expect(nextId(db, "/mismatch-linecount.ts")).toBeUndefined();
      } finally {
        db.close();
      }
    });
  });
});

describe("snapshot-store — corrupt lineage handling", () => {
  async function corruptAnchors(home: string, path: string, anchors: string[]): Promise<void> {
    const db = openRaw(home);
    const snapshot = db
      .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
      .get(path) as { snapshot_id: number };
    updateSnapshotLineage(db, snapshot.snapshot_id, (lines) =>
      lines.map((line, index) => ({
        lineId: line.lineId,
        canonHash: line.canonHash,
        rawHash: line.rawHash,
        anchor: anchors[index] ?? line.anchor,
      })),
    );
    db.close();
  }

  function snapshotCount(home: string, path: string): number {
    const db = openRaw(home);
    const row = db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?").get(path) as {
      n: number;
    };
    db.close();
    return row.n;
  }

  it("treats a row with malformed anchors as a cache miss and deletes it", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/p.ts", "x\ny\n", ["AAAA", "BBBB"]);
      await corruptAnchors(home, "/p.ts", ["ZZ!!", "ZZZZ"]);

      expect(getSnapshot(store, "/p.ts", "x\ny\n")).toBeUndefined();
      expect(snapshotCount(home, "/p.ts")).toBe(0);
    });
  });

  it("keeps a corrupt snapshot when deletion is suppressed", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/p.ts", "x\ny\n", ["AAAA", "BBBB"]);
      await corruptAnchors(home, "/p.ts", ["ZZ!!", "ZZZZ"]);

      expect(getSnapshot(store, "/p.ts", "x\ny\n", "keep")).toBeUndefined();
      expect(snapshotCount(home, "/p.ts")).toBe(1);
    });
  });

  it("treats a truncated lineage as a cache miss and deletes it", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/p.ts", "x\ny\n", ["AAAA", "BBBB"]);
      const db = openRaw(home);
      db.prepare("UPDATE file_snapshots SET lineage = ? WHERE path = ?").run(
        fixtureLineageFromAnchors(["AAAA"]),
        "/p.ts",
      );
      db.close();

      expect(getSnapshot(store, "/p.ts", "x\ny\n")).toBeUndefined();
      expect(snapshotCount(home, "/p.ts")).toBe(0);
    });
  });
});

describe("snapshot-store — pruneMissing", () => {
  it("removes snapshots and their lineage for files that no longer exist", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/gone.ts", "old\n", ["ZZZZ"]);
      await pruneMissing(store);
      expect(getSnapshot(store, "/gone.ts", "old\n")).toBeUndefined();

      const db = openRaw(home);
      const remaining = db
        .prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?")
        .get("/gone.ts") as { n: number };
      const legacy = db
        .prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'",
        )
        .get() as { n: number };
      db.close();
      expect(remaining.n).toBe(0);
      expect(legacy.n).toBe(0);
    });
  });

  it("removes undo entries for files that no longer exist", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertUndo(
        store,
        "/gone.ts",
        {
          content: "old",
          bom: "",
          ending: "\n",
          hashes: ["ZZZZ"],
          resultContent: "new",
        },
        SESSION,
      );
      await pruneMissing(store);
      expect(getUndoEntry(store, "/gone.ts", SESSION)).toBeUndefined();
    });
  });

  it("keeps undo entries for files that still exist", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");

      const store = await loadHashStore();
      upsertUndo(
        store,
        existing,
        {
          content: "old",
          bom: "",
          ending: "\n",
          hashes: ["KEPP"],
          resultContent: "new",
        },
        SESSION,
      );
      await pruneMissing(store);
      expect(getUndoEntry(store, existing, SESSION)).toBeDefined();
    });
  });

  it("keeps snapshots for files that still exist", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");

      const store = await loadHashStore();
      put(store, existing, "keep\n", ["KEPP"]);
      put(store, "/gone.ts", "gone\n", ["GONN"]);
      await pruneMissing(store);

      expect(getSnapshot(store, existing, "keep\n")).toEqual(["KEPP"]);
      expect(getSnapshot(store, "/gone.ts", "gone\n")).toBeUndefined();
    });
  });

  it("prunes against live rows, not a stale snapshot", async () => {
    await withTempHome(async (home) => {
      const keep = join(home, "keep.ts");
      const grown = join(home, "grow.ts");
      await writeFile(keep, "keep\n", "utf-8");
      await writeFile(grown, "grow\n", "utf-8");

      const store = await loadHashStore();
      put(store, keep, "keep\n", ["KEPP"]);
      put(store, "/gone.ts", "gone\n", ["GONN"]);
      put(store, grown, "grow\n", ["GRWW"]);
      await pruneMissing(store);

      expect(getSnapshot(store, keep, "keep\n")).toEqual(["KEPP"]);
      expect(getSnapshot(store, grown, "grow\n")).toEqual(["GRWW"]);
      expect(getSnapshot(store, "/gone.ts", "gone\n")).toBeUndefined();
    });
  });

  it("prunes across multiple stat batches", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const existing: { path: string; hash: string }[] = [];
      for (let i = 0; i < 70; i++) {
        const path = join(home, `keep-${i}.ts`);
        await writeFile(path, "keep\n", "utf-8");
        const hash = `K${String(i).padStart(3, "0")}`;
        put(store, path, "keep\n", [hash]);
        existing.push({ path, hash });
      }
      for (let i = 0; i < 70; i++) {
        put(store, `/gone-${i}.ts`, "gone\n", [`G${String(i).padStart(3, "0")}`]);
      }
      await pruneMissing(store);
      for (const entry of existing) {
        expect(getSnapshot(store, entry.path, "keep\n")).toEqual([entry.hash]);
      }
      for (let i = 0; i < 70; i++) {
        expect(getSnapshot(store, `/gone-${i}.ts`, "gone\n")).toBeUndefined();
      }
    });
  });

  it("preserves the counter of a pruned path that still held a snapshot when pruning began", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/gone.ts", "old\n", ["ZZZZ"]);
      const counterBefore = nextId(store.db, "/gone.ts");
      expect(counterBefore).toBeDefined();

      await pruneMissing(store);

      expect(counterRows(store.db, "/gone.ts")).toHaveLength(1);
      expect(nextId(store.db, "/gone.ts")).toBe(counterBefore);
      const db = openRaw(home);
      const persisted = db
        .prepare("SELECT next_id FROM line_id_counters WHERE path = ?")
        .get("/gone.ts") as { next_id: number } | undefined;
      db.close();
      expect(persisted?.next_id).toBe(counterBefore);
    });
  });

  it("drops the line_id counter of a pruned path once it holds no snapshot and no lease", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      put(store, "/gone.ts", "old\n", ["ZZZZ"]);
      expect(counterRows(store.db, "/gone.ts")).toHaveLength(1);
      store.db.prepare("DELETE FROM file_snapshots WHERE path = ?").run("/gone.ts");
      expect(counterRows(store.db, "/gone.ts")).toHaveLength(1);

      await pruneMissing(store);

      expect(counterRows(store.db, "/gone.ts")).toHaveLength(0);
      const db = openRaw(home);
      const leftovers = db
        .prepare("SELECT next_id FROM line_id_counters WHERE path = ?")
        .all("/gone.ts") as { next_id: number }[];
      db.close();
      expect(leftovers).toHaveLength(0);
    });
  });

  it("keeps the line_id counter of a live path", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");
      const store = await loadHashStore();
      put(store, existing, "keep\n", ["KEPP"]);

      await pruneMissing(store);

      expect(counterRows(store.db, existing)).toHaveLength(1);
    });
  });
});
