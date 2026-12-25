/**
 * #456 — content-addressed CoW 1024-line chunked lineage: versioned migration from
 * packed rows, dirty-chunk-only writes, windowed chunk reads, fail-closed validation
 * with content-hash heal, and dedup-aware vacuum pricing/reclaim. The dual-seed XXH32
 * chunk hash is internal-consistency only (no xxhash-wasm parity contract); a collision
 * is detectable, never silent — write-path byte-compare on a hit plus read recompute.
 */
import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { join } from "path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore, hashStorePath } from "../../src/hash-store";
import { ANCHOR_GENERATION } from "../../src/hashline/hash-identity.js";
import { initHasher } from "../../src/hashline/hasher";
import {
  getSnapshot,
  latestLineageFor,
  snapshotHashFor,
  upsertSnapshot,
  vacuumSnapshots,
} from "../../src/snapshot-store";
import {
  SNAPSHOT_LINEAGE_CHUNK_BYTES,
  assembleChunkedLineageBytes,
  assembleChunkedLineageRangeBytes,
  chunkPackedLineageBytes,
  parseChunkManifest,
  persistLineageChunks,
  resolveSnapshotLineageBytes,
  lineageChunkHash,
  xxh32Bytes,
} from "../../src/snapshot-lineage.js";
import {
  fixtureLineageBytes,
  fixtureLineageFromAnchors,
  insertFileSnapshot,
} from "../support/lineage-fixture";
import { getWritableTempRoot } from "../support/fixtures";

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-lineage-chunked-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run(home);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function encodeAnchor(index: number): string {
  return (
    ALPHABET[Math.floor(index / 238328) % 62]! +
    ALPHABET[Math.floor(index / 3844) % 62]! +
    ALPHABET[Math.floor(index / 62) % 62]! +
    ALPHABET[index % 62]!
  );
}
function hashesFor(count: number): string[] {
  return Array.from({ length: count }, (_, i) => encodeAnchor(i));
}
function contentFor(count: number, changedIndex?: number): string {
  return (
    Array.from({ length: count }, (_, i) => (i === changedIndex ? `changed${i}` : `line${i}`)).join(
      "\n",
    ) + "\n"
  );
}
function totalChanges(db: DatabaseSync): number {
  return (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
}
function chunkCount(db: DatabaseSync): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM lineage_chunks").get() as { n: number }).n;
}
function chunkBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT COALESCE(SUM(length(data)), 0) AS n FROM lineage_chunks").get() as {
      n: number;
    }
  ).n;
}
function downgradeStamp(home: string): void {
  const raw = new DatabaseSync(hashStorePath(), { defensive: false } as never);
  try {
    raw.exec("PRAGMA user_version = 17");
    raw.prepare("DELETE FROM meta WHERE key = 'store_stamp'").run();
  } finally {
    raw.close();
  }
  void home;
}

describe("dual-seed xxh32 chunk hash (#456 cold-read fix)", () => {
  const hex = (bytes: Uint8Array): string =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const cases: [string, Uint8Array, string][] = [
    ["empty", new Uint8Array(0), "055dcc02e78ab736"],
    ["one byte", new Uint8Array([1]), "31f792384f115e2f"],
    ["31 bytes (tail)", new Uint8Array(31).fill(7), "9b7c2ebe82225f89"],
    ["32 bytes (stripe)", new Uint8Array(32).fill(7), "75b84d81011d594f"],
    ["100 bytes", new Uint8Array(100).map((_, i) => i % 127), "44ba897f246f99fa"],
    [
      "full chunk",
      new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_BYTES).map((_, i) => (i * 31) % 128),
      "9e879420692770f9",
    ],
  ];
  it("pins known vectors for the 8-byte LE dual-seed key", () => {
    for (const [name, bytes, expected] of cases) {
      expect(hex(lineageChunkHash(bytes)), name).toBe(expected);
    }
  });
  it("is deterministic and seed-sensitive", () => {
    const bytes = cases[5]![1];
    expect(xxh32Bytes(bytes, 0)).toBe(xxh32Bytes(bytes.slice(), 0));
    expect(xxh32Bytes(bytes, 0)).not.toBe(xxh32Bytes(bytes, 0x9e3779b1));
    expect(hex(lineageChunkHash(bytes))).toBe(hex(lineageChunkHash(bytes.slice())));
  });
  it("avalanches: a 1-byte flip changes the full-chunk hash", () => {
    const base = cases[5]![1];
    for (const at of [0, 8000, base.byteLength - 1]) {
      const flipped = base.slice();
      flipped[at] ^= 1;
      expect(hex(lineageChunkHash(flipped))).not.toBe(hex(lineageChunkHash(base)));
    }
  });
});

describe("chunked lineage write path (#456)", () => {
  it("stores a manifest + deduped chunks; a 1-line edit writes one dirty chunk", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/big.ts";
      const count = 3000;
      const content = contentFor(count);
      upsertSnapshot(store, {
        path,
        snapshotHash: snapshotHashFor(content),
        lineCount: count,
        hashes: hashesFor(count),
        content,
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const row = db
        .prepare(
          "SELECT lineage, lineage_mode, length(lineage) AS n FROM file_snapshots WHERE path = ?",
        )
        .get(path) as { lineage: Uint8Array; lineage_mode: string; n: number };
      expect(row.lineage_mode).toBe("chunked");
      expect(row.n).toBe(3 * 8);
      expect(chunkCount(db)).toBe(3);
      expect(chunkBytes(db)).toBe(count * 16);
      expect(getSnapshot(store, path, content)).toEqual(hashesFor(count));

      const chunksBefore = chunkCount(db);
      const bytesBefore = chunkBytes(db);
      const changed = contentFor(count, 1500);
      const changedIds = hashesFor(count).map((_, i) => i + 1);
      upsertSnapshot(store, {
        path,
        snapshotHash: snapshotHashFor(changed),
        lineCount: count,
        hashes: hashesFor(count),
        content: changed,
        lineIds: changedIds,
      });
      expect(chunkCount(db) - chunksBefore).toBe(1);
      expect(chunkBytes(db) - bytesBefore).toBe(SNAPSHOT_LINEAGE_CHUNK_BYTES);
      expect(getSnapshot(store, path, changed)).toEqual(hashesFor(count));
      expect(latestLineageFor(store, path)).toHaveLength(count);
    });
  });

  it("windowed range assembly fetches only overlapping chunks", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 3000;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const fetched: number[] = [];
      const statementSql = new WeakMap<object, string>();
      const dbProto = DatabaseSync.prototype as unknown as {
        prepare: (sql: string) => unknown;
      };
      const originalPrepare = dbProto.prepare;
      dbProto.prepare = function patchedPrepare(this: unknown, sql: string) {
        const statement = originalPrepare.call(this, sql);
        statementSql.set(statement as object, sql);
        return statement;
      };
      const stmtProto = StatementSync.prototype as unknown as Record<
        string,
        (...args: never[]) => unknown
      >;
      const originalGet = stmtProto.get!;
      stmtProto.get = function patchedGet(this: object, ...args: never[]) {
        const row = originalGet.apply(this, args as never[]) as { data?: Uint8Array } | undefined;
        const sql = statementSql.get(this);
        if (sql?.includes("FROM lineage_chunks") && row?.data !== undefined) {
          fetched.push(row.data.byteLength);
        }
        return row;
      } as typeof originalGet;
      const originalAll = stmtProto.all!;
      stmtProto.all = function patchedAll(this: object, ...args: never[]) {
        const rows = originalAll.apply(this, args as never[]) as { data?: Uint8Array }[];
        const sql = statementSql.get(this);
        if (sql?.includes("FROM lineage_chunks")) {
          for (const row of rows) {
            if (row?.data !== undefined) fetched.push(row.data.byteLength);
          }
        }
        return rows;
      } as typeof originalAll;
      try {
        const { manifest } = chunkPackedLineageBytes(packed);
        persistLineageChunks(db, packed);
        fetched.length = 0;
        const range = assembleChunkedLineageRangeBytes(db, manifest, count, 100, 200);
        expect(range).not.toBeNull();
        expect(range!.byteLength).toBe(100 * 16);
        expect(fetched).toEqual([SNAPSHOT_LINEAGE_CHUNK_BYTES]);
        expect(range!.subarray(0, 16)).toEqual(packed.subarray(100 * 16, 101 * 16));
        fetched.length = 0;
        const full = assembleChunkedLineageBytes(db, manifest, count);
        expect(full).toEqual(packed);
        expect(fetched).toHaveLength(3);
      } finally {
        dbProto.prepare = originalPrepare;
        stmtProto.get = originalGet;
        stmtProto.all = originalAll;
      }
    });
  });
  it("persist with a validated predecessor packed reuses position-identical chunk hashes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 3000;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      expect(chunkCount(db)).toBe(3);
      const changed = Uint8Array.from(packed);
      changed[1500 * 16 + 4] = changed[1500 * 16 + 4]! ^ 0xff;
      const changedManifest = persistLineageChunks(db, changed, undefined, {
        manifest,
        lineCount: count,
        packed,
      });
      expect(changedManifest).toEqual(chunkPackedLineageBytes(changed).manifest);
      expect(chunkCount(db)).toBe(4);
      expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
    });
  });
});

describe("chunked lineage migration (#456)", () => {
  it("converts packed rows once on a stamp-due open; reopen performs zero writes", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const db = store.db;
      const packed = fixtureLineageFromAnchors(hashesFor(1500), {
        lineIds: hashesFor(1500).map((_, i) => i + 1),
      });
      const id = insertFileSnapshot(db, {
        path: "/legacy.ts",
        snapshotHash: "legacy-hash",
        lineCount: 1500,
        createdAt: 1000,
        lineage: packed,
      });
      shutdownHashStore();
      downgradeStamp(home);

      const reopened = await loadHashStore();
      const row = reopened.db
        .prepare("SELECT lineage, lineage_mode FROM file_snapshots WHERE snapshot_id = ?")
        .get(id) as { lineage: Uint8Array; lineage_mode: string };
      expect(row.lineage_mode).toBe("chunked");
      const hashes = parseChunkManifest(row.lineage, 1500);
      expect(hashes).toHaveLength(2);
      const resolved = resolveSnapshotLineageBytes(
        reopened.db,
        row.lineage_mode,
        row.lineage,
        1500,
      );
      expect(resolved).toEqual(packed);
      expect(chunkCount(reopened.db)).toBe(2);

      shutdownHashStore();
      const reopenedAgain = await loadHashStore();
      expect(totalChanges(reopenedAgain.db)).toBe(0);
    });
  });

  it("leaves invalid packed rows packed (fail-closed reads heal by content)", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const bad = new Uint8Array(3 * 16);
      bad[12] = 0x01;
      const id = insertFileSnapshot(store.db, {
        path: "/bad.ts",
        snapshotHash: "bad-hash",
        lineCount: 3,
        createdAt: 1000,
        lineage: bad,
      });
      shutdownHashStore();
      downgradeStamp(home);
      const reopened = await loadHashStore();
      const row = reopened.db
        .prepare("SELECT lineage_mode FROM file_snapshots WHERE snapshot_id = ?")
        .get(id) as { lineage_mode: string | null };
      expect(row.lineage_mode).toBeNull();
    });
  });
});

describe("chunked lineage corruption (#456)", () => {
  async function seedChunked(run: (db: DatabaseSync, id: number) => Promise<void> | void) {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = contentFor(1200);
      upsertSnapshot(store, {
        path: "/corrupt.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      const row = store.db
        .prepare("SELECT snapshot_id, lineage FROM file_snapshots WHERE path = ?")
        .get("/corrupt.ts") as { snapshot_id: number; lineage: Uint8Array };
      await run(store.db, row.snapshot_id);
      expect(getSnapshot(store, "/corrupt.ts", content)).toBeUndefined();
    });
  }

  it("flipped chunk byte reads invalid", async () => {
    await seedChunked((db) => {
      const chunk = db.prepare("SELECT chunk_hash, data FROM lineage_chunks LIMIT 1").get() as {
        chunk_hash: Uint8Array;
        data: Uint8Array;
      };
      const corrupted = Uint8Array.from(chunk.data);
      corrupted[12] = 0x80 | 0x21;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupted,
        chunk.chunk_hash,
      );
    });
  });

  it("missing chunk row reads invalid", async () => {
    await seedChunked((db) => {
      db.prepare(
        "DELETE FROM lineage_chunks WHERE chunk_hash = (SELECT chunk_hash FROM lineage_chunks LIMIT 1)",
      ).run();
    });
  });

  it("flipped chunk byte reads invalid after a validated read populated the chunk cache", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const content = contentFor(1200);
      upsertSnapshot(store, {
        path: "/corrupt-cached.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      expect(getSnapshot(store, "/corrupt-cached.ts", content)).toEqual(hashesFor(1200));
      const chunk = db.prepare("SELECT chunk_hash, data FROM lineage_chunks LIMIT 1").get() as {
        chunk_hash: Uint8Array;
        data: Uint8Array;
      };
      const corrupted = Uint8Array.from(chunk.data);
      corrupted[12] = 0x80 | 0x21;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupted,
        chunk.chunk_hash,
      );
      expect(getSnapshot(store, "/corrupt-cached.ts", content)).toBeUndefined();
    });
  });

  it("truncated manifest reads invalid", async () => {
    await seedChunked((db, id) => {
      const row = db
        .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_id = ?")
        .get(id) as {
        lineage: Uint8Array;
      };
      db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?").run(
        row.lineage.slice(0, row.lineage.byteLength - 1),
        id,
      );
    });
  });

  it("wrong chunk hash in manifest reads invalid", async () => {
    await seedChunked((db, id) => {
      const row = db
        .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_id = ?")
        .get(id) as {
        lineage: Uint8Array;
      };
      const forged = Uint8Array.from(row.lineage);
      forged[0] = forged[0]! ^ 0xff;
      db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?").run(forged, id);
    });
  });
});

describe("vacuum chunk pricing and reclaim (#456)", () => {
  it("prices shared chunks once and reclaims only after the last referencer evicts", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 1500;
      const contentA = contentFor(count);
      const contentB = contentFor(count, 10);
      upsertSnapshot(store, {
        path: "/vac.ts",
        snapshotHash: snapshotHashFor(contentA),
        lineCount: count,
        hashes: hashesFor(count),
        content: contentA,
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      upsertSnapshot(store, {
        path: "/vac.ts",
        snapshotHash: snapshotHashFor(contentB),
        lineCount: count,
        hashes: hashesFor(count),
        content: contentB,
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      expect(chunkCount(db)).toBe(3);
      const result = vacuumSnapshots(db);
      expect(result.totalBytes).toBe(2 * 16 + 2 * SNAPSHOT_LINEAGE_CHUNK_BYTES + 476 * 16);

      const ids = db
        .prepare("SELECT snapshot_id FROM file_snapshots ORDER BY created_at ASC, snapshot_id ASC")
        .all() as { snapshot_id: number }[];
      const [first] = ids;
      db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(first!.snapshot_id);
      vacuumSnapshots(db);
      expect(chunkCount(db)).toBe(2);
      const [second] = db.prepare("SELECT snapshot_id FROM file_snapshots").all() as {
        snapshot_id: number;
      }[];
      db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(second!.snapshot_id);
      const empty = vacuumSnapshots(db);
      expect(empty.totalBytes).toBe(0);
      expect(chunkCount(db)).toBe(0);
      void ANCHOR_GENERATION;
      void fixtureLineageBytes;
      void StatementSync;
    });
  });

  it("a pinned snapshot's chunks survive vacuum of its sibling", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const packed = fixtureLineageFromAnchors(hashesFor(1200), {
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      const { manifest, chunks } = chunkPackedLineageBytes(packed);
      for (const chunk of chunks) {
        db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          chunk.hash,
          chunk.data,
        );
      }
      db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage, lineage_mode) VALUES (?, ?, ?, ?, 1, ?, ?, 'chunked')",
      ).run("/pinned.ts", "pinned-hash", 1200, 1000, ANCHOR_GENERATION, manifest);
      db.prepare(
        "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, snapshot_hash, updated_at) VALUES (?, 'x', '', '\\n', '[]', 'x', ?, ?)",
      ).run("/pinned.ts", "pinned-hash", Date.now());
      const result = vacuumSnapshots(db);
      expect(result.evicted).toBe(0);
      expect(chunkCount(db)).toBe(2);
    });
  });
});
