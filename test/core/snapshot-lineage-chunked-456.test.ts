/**
 * #456 — content-addressed CoW 1024-line chunked lineage: versioned migration from
 * packed rows, dirty-chunk-only writes, windowed chunk reads, fail-closed validation
 * with content-hash heal, and dedup-aware vacuum pricing/reclaim. The dual-seed XXH32
 * chunk hash is internal-consistency only (no xxhash-wasm parity contract); a collision
 * is detectable, never silent — write-path byte-compare on a hit plus read recompute.
 */
import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, readFile, rm } from "fs/promises";
import { join } from "path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore, hashStorePath } from "../../src/hash-store";
import { ANCHOR_GENERATION } from "../../src/hashline/canon-epoch.js";
import { initHasher } from "../../src/hashline/hasher.js";
import {
  getSnapshot,
  latestLineageFor,
  snapshotHashFor,
  upsertSnapshot,
  vacuumSnapshots,
  findStatSnapshotFor,
  adoptStatSnapshotFor,
} from "../../src/snapshot-store";
import {
  SNAPSHOT_LINEAGE_CHUNK_BYTES,
  assembleChunkedLineageBytes,
  assembleChunkedLineageRangeBytes,
  chunkPackedLineageBytes,
  parseChunkManifest,
  persistLineageChunks,
  resolveSnapshotLineageBytes,
  clearValidatedLineageChunkCache,
  lineageChunkHash,
  reclaimUnreferencedLineageChunks,
  seedValidatedLineageChunk_TEST_ONLY,
  deleteUnreferencedLineageChunks,
  xxh32Bytes,
} from "../../src/snapshot-lineage.js";
import { retireAbsentLeasesInRange } from "../../src/served-session/session.js";
import {
  fixtureLineageBytes,
  fixtureLineageFromAnchors,
  insertFileSnapshot,
} from "../support/lineage-fixture";
import { getWritableTempRoot } from "../support/fixtures";
import { runJanitor } from "../../src/store-janitor";
import { SERVED_MAX_LINES } from "../../src/constants";
import { diagnosticsLogPath } from "../../src/diagnostics";
import {
  STORE_JANITOR_DEFAULTS,
  type StoreJanitorSettings,
} from "../../src/store-kernel/settings.js";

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
  it("persist with a predecessor manifest reuses position-identical chunk hashes", async () => {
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
      const changedManifest = persistLineageChunks(db, changed, {
        manifest,
        lineCount: count,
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
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — an under-budget pass no longer pays the orphan scan (gated to reclaim-triggered passes): the last-referencer-gone chunk waits; an explicit reclaim pass still removes exactly it.
      expect(chunkCount(db)).toBe(3);
      expect(deleteUnreferencedLineageChunks(db)).toBe(1);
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

describe("review round-1: corrupt heal, predecessor fetch, cache generation (#456)", () => {
  it("corrupt chunk row is replaced on re-materialization (heal completes, chunk valid again)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const content = contentFor(1200);
      const descriptor = {
        path: "/heal.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      };
      upsertSnapshot(store, descriptor);
      const chunk = db.prepare("SELECT chunk_hash, data FROM lineage_chunks LIMIT 1").get() as {
        chunk_hash: Uint8Array;
        data: Uint8Array;
      };
      const corrupted = Uint8Array.from(chunk.data);
      corrupted[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupted,
        chunk.chunk_hash,
      );
      expect(getSnapshot(store, "/heal.ts", content)).toBeUndefined();
      upsertSnapshot(store, descriptor);
      expect(getSnapshot(store, "/heal.ts", content)).toEqual(hashesFor(1200));
      const restored = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(chunk.chunk_hash) as { data: Uint8Array };
      expect(restored.data).toEqual(chunk.data);
      expect(lineageChunkHash(restored.data)).toEqual(chunk.chunk_hash);
    });
  });

  it("persist byte-compares cache-miss chunks: corrupt row healed via DELETE+INSERT with exact byte counter, missing predecessor chunk re-inserted", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 3000;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      const counterBytes = () =>
        (
          db.prepare("SELECT bytes FROM snapshot_chunk_bytes WHERE id = 1").get() as {
            bytes: number;
          }
        ).bytes;
      expect(counterBytes()).toBe(chunkBytes(db));
      const firstChunk = db
        .prepare("SELECT chunk_hash, data FROM lineage_chunks ORDER BY rowid LIMIT 1")
        .get() as { chunk_hash: Uint8Array; data: Uint8Array };
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // Corrupt with a DIFFERENT length: the old INSERT OR REPLACE heal double-counted

      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // (old length kept + new length added) because REPLACE never fires DELETE triggers.

      const corrupted = firstChunk.data.subarray(0, 512);
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        corrupted,
        firstChunk.chunk_hash,
      );
      expect(persistLineageChunks(db, packed)).toEqual(manifest);
      const repaired = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstChunk.chunk_hash) as { data: Uint8Array };
      expect(lineageChunkHash(repaired.data)).toEqual(firstChunk.chunk_hash);
      expect(counterBytes()).toBe(chunkBytes(db));
      const last = parseChunkManifest(manifest, count)![2]!;
      db.prepare("DELETE FROM lineage_chunks WHERE chunk_hash = ?").run(last);
      expect(chunkCount(db)).toBe(2);
      const changed = Uint8Array.from(packed);
      changed[1500 * 16 + 4] ^= 0xff;
      const changedManifest = persistLineageChunks(db, changed, {
        manifest,
        lineCount: count,
      });
      expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
      expect(chunkCount(db)).toBe(4);
      expect(counterBytes()).toBe(chunkBytes(db));
    });
  });

  it("DELETE of a chunk after a warm read invalidates the assembled cache (generation bump) and heals", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const content = contentFor(1200);
      const descriptor = {
        path: "/gen.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      };
      upsertSnapshot(store, descriptor);
      const counter = () =>
        db.prepare("SELECT bytes, generation FROM snapshot_chunk_bytes WHERE id = 1").get() as {
          bytes: number;
          generation: number;
        };
      expect(getSnapshot(store, "/gen.ts", content)).toEqual(hashesFor(1200));
      const warm = counter();
      expect(warm.bytes).toBe(1200 * 16);
      expect(counter().bytes).toBe(chunkBytes(db));
      db.prepare(
        "DELETE FROM lineage_chunks WHERE chunk_hash = (SELECT chunk_hash FROM lineage_chunks LIMIT 1)",
      ).run();
      const afterDelete = counter();
      expect(afterDelete.generation).toBeGreaterThan(warm.generation);
      expect(afterDelete.bytes).toBe(warm.bytes - SNAPSHOT_LINEAGE_CHUNK_BYTES);
      expect(getSnapshot(store, "/gen.ts", content)).toBeUndefined();
      upsertSnapshot(store, descriptor);
      expect(getSnapshot(store, "/gen.ts", content)).toEqual(hashesFor(1200));
      expect(counter().bytes).toBe(1200 * 16);
      expect(counter().bytes).toBe(chunkBytes(db));
      const row = db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
        .get("/gen.ts") as {
        snapshot_id: number;
      };
      const fast = vacuumSnapshots(db, { protectSnapshotIds: [row.snapshot_id] });
      const full = vacuumSnapshots(db);
      expect(fast.totalBytes).toBe(full.totalBytes);
      expect(full.totalBytes).toBe(16 + 1200 * 16);
    });
  });

  it("crafted oversized manifest fails closed to null/undefined without throwing or allocating per-chunk slices", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const hugeLines = 33_554_432;
      const hugeManifest = new Uint8Array(Math.ceil(hugeLines / 1024) * 8);
      expect(resolveSnapshotLineageBytes(db, "chunked", hugeManifest, hugeLines)).toBeNull();
      expect(assembleChunkedLineageBytes(db, hugeManifest, hugeLines)).toBeNull();
      expect(parseChunkManifest(new Uint8Array(300_000), 10)).toBeNull();
      const content = contentFor(1200);
      db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage, lineage_mode) VALUES (?, ?, ?, ?, 1, ?, ?, 'chunked')",
      ).run("/huge.ts", snapshotHashFor(content), hugeLines, 1000, ANCHOR_GENERATION, hugeManifest);
      expect(getSnapshot(store, "/huge.ts", content)).toBeUndefined();
    });
  });
});

describe("review round-1: vacuum/janitor reclaim (#456)", () => {
  it("malformed manifest aborts chunk reclaim fail-closed (referenced chunks survive vacuum)", async () => {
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
      ).run("/good.ts", "good-hash", 1200, 1000, ANCHOR_GENERATION, manifest);
      db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage, lineage_mode) VALUES (?, ?, ?, ?, 1, ?, ?, 'chunked')",
      ).run("/bad-manifest.ts", "bad-hash", 1200, 2000, ANCHOR_GENERATION, new Uint8Array(7));
      const orphanHash = lineageChunkHash(new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_BYTES).fill(3));
      db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
        orphanHash,
        new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_BYTES).fill(3),
      );
      expect(chunkCount(db)).toBe(3);
      const vacuumed = vacuumSnapshots(db);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — malformed row priced at its 7 manifest bytes only; valid row priced manifest (16) + its chunk bytes (1200*16). The undercount is surfaced, never silent.
      expect(vacuumed.totalBytes).toBe(7 + 16 + 1200 * 16);
      const diagnosticLog = await readFile(diagnosticsLogPath(), "utf-8").catch(() => "");
      expect(diagnosticLog).toContain("malformed chunked lineage manifest");
      const bad = db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
        .get("/bad-manifest.ts");
      expect(bad).toBeDefined();
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — #456 round-3: force the reclaim-triggered pass directly (vacuum scan-gating alone proved nothing): the malformed manifest aborts the scan, so the orphan is NOT deleted and every referenced chunk survives.
      expect(deleteUnreferencedLineageChunks(db)).toBe(0);
      expect(chunkCount(db)).toBe(3);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — companion valid-manifest case: with the malformed row gone the same pass reclaims exactly the orphan and keeps the referenced chunks.
      db.prepare("DELETE FROM file_snapshots WHERE path = ?").run("/bad-manifest.ts");
      expect(reclaimUnreferencedLineageChunks(db).chunks).toBe(1);
      expect(chunkCount(db)).toBe(2);
      for (const chunk of chunks) {
        const surviving = db
          .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
          .get(chunk.hash) as { data: Uint8Array } | undefined;
        expect(surviving?.data).toEqual(chunk.data);
      }
    });
  });

  it("janitor deletes a foreign snapshot and reclaims only its uniquely-referenced chunks, reporting bytes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const packedCurrent = fixtureLineageFromAnchors(hashesFor(1200), {
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      const packedForeign = Uint8Array.from(packedCurrent);
      packedForeign[10 * 16 + 4] ^= 0xff;
      const current = chunkPackedLineageBytes(packedCurrent);
      const foreign = chunkPackedLineageBytes(packedForeign);
      for (const chunk of [...current.chunks, ...foreign.chunks]) {
        db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          chunk.hash,
          chunk.data,
        );
      }
      expect(chunkCount(db)).toBe(3);
      const insertSnapshot = db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage, lineage_mode) VALUES (?, ?, ?, ?, 1, ?, ?, 'chunked')",
      );
      insertSnapshot.run(
        "/janitor.ts",
        "current-hash",
        1200,
        1000,
        ANCHOR_GENERATION,
        current.manifest,
      );
      insertSnapshot.run(
        "/janitor.ts",
        "foreign-hash",
        1200,
        900,
        ANCHOR_GENERATION + 99,
        foreign.manifest,
      );
      const settings: StoreJanitorSettings = {
        mode: STORE_JANITOR_DEFAULTS.mode,
        intervalMs: 60_000,
        batchSize: 64,
      };
      const outcome = runJanitor({ db, now: 1_700_000_000_000, settings });
      expect(outcome.deleted.snapshots).toBe(1);
      expect(outcome.deleted.lineage).toBe(SNAPSHOT_LINEAGE_CHUNK_BYTES);
      expect(chunkCount(db)).toBe(2);
    });
  });

  it("missing chunk row is priced at 0 actual bytes by vacuum (not the expected span)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const content = contentFor(1200);
      upsertSnapshot(store, {
        path: "/missing-price.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      const hashes = db
        .prepare("SELECT lineage FROM file_snapshots WHERE path = ?")
        .get("/missing-price.ts") as {
        lineage: Uint8Array;
      };
      const secondHash = parseChunkManifest(hashes.lineage, 1200)![1]!;
      db.prepare("DELETE FROM lineage_chunks WHERE chunk_hash = ?").run(secondHash);
      const result = vacuumSnapshots(db);
      expect(result.totalBytes).toBe(16 + SNAPSHOT_LINEAGE_CHUNK_BYTES);
    });
  });

  it("chunk with a valid recomputed hash over an out-of-alphabet anchor byte fails closed and heals", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const content = contentFor(1200);
      upsertSnapshot(store, {
        path: "/anchor.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      const row = db
        .prepare("SELECT snapshot_id, lineage FROM file_snapshots WHERE path = ?")
        .get("/anchor.ts") as {
        snapshot_id: number;
        lineage: Uint8Array;
      };
      const first = db.prepare("SELECT data FROM lineage_chunks LIMIT 1").get() as {
        data: Uint8Array;
      };
      const badData = Uint8Array.from(first.data);
      badData[12] = 0x01;
      const badHash = lineageChunkHash(badData);
      db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
        badHash,
        badData,
      );
      const forged = Uint8Array.from(row.lineage);
      forged.set(badHash, 0);
      db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?").run(
        forged,
        row.snapshot_id,
      );
      expect(assembleChunkedLineageBytes(db, forged, 1200)).toBeNull();
      expect(getSnapshot(store, "/anchor.ts", content)).toBeUndefined();
      upsertSnapshot(store, {
        path: "/anchor.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      expect(getSnapshot(store, "/anchor.ts", content)).toEqual(hashesFor(1200));
    });
  });
});

describe("review round-1: over-budget pinned retention + 100k delta + stat window probe (#456)", () => {
  async function runRetentionPinTest(kind: "undo" | "lease" | "dense"): Promise<void> {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/retention.ts";
      const hashes = hashesFor(1200);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — direct inserts (upsertSnapshot would auto-vacuum retention mid-build): version k differs from base only in chunk 0, so chunk 1 is shared by all twelve.
      const basePacked = fixtureLineageFromAnchors(hashes, {
        lineIds: hashes.map((_, i) => i + 1),
      });
      const insertSnapshot = db.prepare(
        "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage, lineage_mode) VALUES (?, ?, ?, ?, 1, ?, ?, 'chunked')",
      );
      for (let version = 0; version < 12; version++) {
        const packed = Uint8Array.from(basePacked);
        packed[4] = (packed[4]! ^ (version + 1)) & 0xff;
        const { manifest: versionManifest, chunks } = chunkPackedLineageBytes(packed);
        for (const chunk of chunks) {
          db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
            chunk.hash,
            chunk.data,
          );
        }
        insertSnapshot.run(
          path,
          `retention-hash-${version}`,
          1200,
          1000 + version,
          ANCHOR_GENERATION,
          versionManifest,
        );
      }
      const rows = db
        .prepare(
          "SELECT snapshot_id, snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at ASC, snapshot_id ASC",
        )
        .all(path) as {
        snapshot_id: number;
        snapshot_hash: string;
      }[];
      expect(rows).toHaveLength(12);
      const pinned = rows[0]!;
      if (kind === "undo") {
        db.prepare(
          "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, snapshot_hash, updated_at) VALUES (?, 'x', '', '\n', '[]', 'x', ?, ?)",
        ).run(path, pinned.snapshot_hash, Date.now());
      } else if (kind === "lease") {
        db.prepare(
          "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        ).run("sess-pin", path, hashes[0], 1, "0", pinned.snapshot_hash, 1, Date.now());
      } else {
        db.prepare(
          "INSERT INTO served_session_meta (session_id, file_path, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, updated_at) VALUES (?, ?, 'dense', ?, ?, ?)",
        ).run("sess-dense", path, pinned.snapshot_id, pinned.snapshot_hash, Date.now());
      }
      const chunksBefore = chunkCount(db);
      const result = vacuumSnapshots(db);
      expect(result.evicted).toBe(2);
      const surviving = db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE snapshot_id = ?")
        .get(pinned.snapshot_id);
      expect(surviving).toBeDefined();
      expect(chunkCount(db)).toBe(chunksBefore - 2);
      expect(result.pinnedBytes).toBe(16 + SNAPSHOT_LINEAGE_CHUNK_BYTES + 176 * 16);
    });
  }

  it("over-retention vacuum keeps an undo-pinned oldest snapshot and its shared chunk, counting pinned bytes post-eviction", async () => {
    await runRetentionPinTest("undo");
  });

  it("over-retention vacuum keeps an active-lease-pinned oldest snapshot", async () => {
    await runRetentionPinTest("lease");
  });

  it("over-retention vacuum keeps a dense-mirror-pinned oldest snapshot", async () => {
    await runRetentionPinTest("dense");
  });

  it("1-line edit at 100k lines writes exactly one dirty chunk (16384 bytes) and a 784-byte manifest", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 100_000;
      const content = contentFor(count);
      upsertSnapshot(store, {
        path: "/huge100k.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: count,
        hashes: hashesFor(count),
        content,
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const manifestLen = () =>
        (
          db
            .prepare(
              "SELECT length(lineage) AS n FROM file_snapshots WHERE path = ? ORDER BY snapshot_id DESC LIMIT 1",
            )
            .get("/huge100k.ts") as { n: number }
        ).n;
      expect(manifestLen()).toBe(Math.ceil(count / 1024) * 8);
      const chunksBefore = chunkCount(db);
      const bytesBefore = chunkBytes(db);
      const changed = contentFor(count, 50_000);
      upsertSnapshot(store, {
        path: "/huge100k.ts",
        snapshotHash: snapshotHashFor(changed),
        lineCount: count,
        hashes: hashesFor(count),
        content: changed,
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      expect(chunkCount(db) - chunksBefore).toBe(1);
      expect(chunkBytes(db) - bytesBefore).toBe(SNAPSHOT_LINEAGE_CHUNK_BYTES);
      expect(manifestLen()).toBe(Math.ceil(count / 1024) * 8);
    });
  });

  it("stat-hit windowed read + adoption at 30k lines fetch only overlapping chunks (production entry probe)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe30k.ts";
      const count = 30_000;
      const statKey = "stat-30k";
      const content = contentFor(count);
      const snapshotHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash,
          lineCount: count,
          hashes: hashesFor(count),
          content,
          lineIds: hashesFor(count).map((_, i) => i + 1),
        },
        { statKey },
      );
      const fetched: number[] = [];
      const statementSql = new WeakMap<object, string>();
      const dbProto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown };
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
        if (sql?.includes("FROM lineage_chunks") && row?.data !== undefined)
          fetched.push(row.data.byteLength);
        return row;
      } as typeof originalGet;
      const originalAll = stmtProto.all!;
      stmtProto.all = function patchedAll(this: object, ...args: never[]) {
        const rows = originalAll.apply(this, args as never[]) as { data?: Uint8Array }[];
        const sql = statementSql.get(this);
        if (sql?.includes("FROM lineage_chunks")) {
          for (const row of rows) if (row?.data !== undefined) fetched.push(row.data.byteLength);
        }
        return rows;
      } as typeof originalAll;
      try {
        const matched = await findStatSnapshotFor(path, statKey);
        expect(matched).toBeDefined();
        fetched.length = 0;
        const rows = matched!.anchorsInRange(15_000, 15_010);
        expect(rows).toHaveLength(10);
        expect(rows[0]).toMatchObject({ lineNumber: 15_001, anchor: hashesFor(count)[15_000] });
        expect(fetched.length).toBeGreaterThan(0);
        expect(fetched.length).toBeLessThanOrEqual(2);
        expect(fetched.every((n) => n === SNAPSHOT_LINEAGE_CHUNK_BYTES)).toBe(true);
        fetched.length = 0;
        const committed = await adoptStatSnapshotFor(
          { path, statKey, snapshotHash },
          {
            retireLeases: true,
            leases: {
              sessionKey: "probe-session",
              rows: [{ position: 15_000, hash: hashesFor(count)[15_000]! }],
            },
          },
        );
        expect(committed).toBe(true);
        expect(fetched.length).toBeGreaterThan(0);
        expect(fetched.length).toBeLessThanOrEqual(4);
        expect(fetched.every((n) => n === SNAPSHOT_LINEAGE_CHUNK_BYTES)).toBe(true);
        const lease = db
          .prepare(
            "SELECT anchor FROM served_leases WHERE file_path = ? AND served_snapshot_hash = ?",
          )
          .get(path, snapshotHash) as { anchor: string } | undefined;
        expect(lease?.anchor).toBe(hashesFor(count)[15_000]);
      } finally {
        dbProto.prepare = originalPrepare;
        stmtProto.get = originalGet;
        stmtProto.all = originalAll;
      }
    });
  });
});

describe("round-2 remediation (#456)", () => {
  function countChunkFetches(): { fetched: number[]; restore: () => void } {
    const fetched: number[] = [];
    const statementSql = new WeakMap<object, string>();
    const dbProto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown };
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
      if (sql?.includes("FROM lineage_chunks") && row?.data !== undefined)
        fetched.push(row.data.byteLength);
      return row;
    } as typeof originalGet;
    const originalAll = stmtProto.all!;
    stmtProto.all = function patchedAll(this: object, ...args: never[]) {
      const rows = originalAll.apply(this, args as never[]) as { data?: Uint8Array }[];
      const sql = statementSql.get(this);
      if (sql?.includes("FROM lineage_chunks")) {
        for (const row of rows) if (row?.data !== undefined) fetched.push(row.data.byteLength);
      }
      return rows;
    } as typeof originalAll;
    return {
      fetched,
      restore: () => {
        dbProto.prepare = originalPrepare;
        stmtProto.get = originalGet;
        stmtProto.all = originalAll;
      },
    };
  }

  it("stat adoption never retires an other-snapshot lease for a live line outside the served page; a proven-absent one retires", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/multi-session.ts";
      const count = 3000;
      const statKey = "stat-multi";
      const content = contentFor(count);
      const snapshotHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash,
          lineCount: count,
          hashes: hashesFor(count),
          content,
          lineIds: hashesFor(count).map((_, i) => i + 1),
        },
        { statKey },
      );
      const insertLease = db.prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      );
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // Live line 2500 (outside the served page at line 101), bound to another snapshot by another session.

      insertLease.run(
        "other-session",
        path,
        encodeAnchor(2499),
        2500,
        "0",
        "other-hash",
        2500,
        1000,
      );
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // Absent line_id, also bound to the other snapshot: proven absent from the complete lineage.

      insertLease.run(
        "other-session-2",
        path,
        encodeAnchor(2999),
        999999,
        "0",
        "other-hash",
        3000,
        1000,
      );
      const committed = await adoptStatSnapshotFor(
        { path, statKey, snapshotHash },
        {
          retireLeases: true,
          leases: {
            sessionKey: "adopter",
            rows: [{ position: 100, hash: hashesFor(count)[100]! }],
          },
        },
      );
      expect(committed).toBe(true);
      const retiredAt = (session: string) =>
        (
          db.prepare("SELECT retired_at FROM served_leases WHERE session_id = ?").get(session) as {
            retired_at: number | null;
          }
        ).retired_at;
      expect(retiredAt("other-session")).toBeNull();
      expect(retiredAt("other-session-2")).not.toBeNull();
    });
  });

  it("two-window stat adoption fetches only the overlapped chunks and grants both windows from the resolved ranges", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/two-window.ts";
      const count = 30_000;
      const statKey = "stat-two-window";
      const content = contentFor(count);
      const snapshotHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash,
          lineCount: count,
          hashes: hashesFor(count),
          content,
          lineIds: hashesFor(count).map((_, i) => i + 1),
        },
        { statKey },
      );
      const rows = [
        ...Array.from({ length: 10 }, (_, i) => 100 + i),
        ...Array.from({ length: 10 }, (_, i) => 29_000 + i),
      ].map((position) => ({ position, hash: hashesFor(count)[position]! }));
      const probe = countChunkFetches();
      let committed: boolean;
      try {
        committed = await adoptStatSnapshotFor(
          { path, statKey, snapshotHash },
          { retireLeases: true, leases: { sessionKey: "mw-session", rows } },
        );
      } finally {
        probe.restore();
      }
      expect(committed).toBe(true);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // One chunk per window (line 100 in chunk 0, line 29000 in chunk 28); the grant reuses the adoption-resolved ranges, so no second fetch and no intermediate chunks.

      expect(probe.fetched.length).toBeLessThanOrEqual(2);
      expect(probe.fetched.every((n) => n === SNAPSHOT_LINEAGE_CHUNK_BYTES)).toBe(true);
      const granted = (
        db
          .prepare("SELECT COUNT(*) AS n FROM served_leases WHERE session_id = 'mw-session'")
          .get() as { n: number }
      ).n;
      expect(granted).toBe(20);
    });
  });

  it("warm predecessor persist fetches zero chunk bytes for unchanged chunks and inserts only the dirty chunk", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 5120;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — #456 round-3 fix B: chunks inserted by the persist above carry a null cache stamp (a rollback would un-insert them), so warm the stamps with a validated fetch — the same read a real edit cycle performs between edits — before probing skip-fetch.
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const changed = Uint8Array.from(packed);
      changed[2500 * 16 + 4] ^= 0xff;
      const probe = countChunkFetches();
      let changedManifest: Uint8Array;
      try {
        changedManifest = persistLineageChunks(db, changed, { manifest, lineCount: count });
      } finally {
        probe.restore();
      }
      expect(probe.fetched).toEqual([]);
      expect(changedManifest).toEqual(chunkPackedLineageBytes(changed).manifest);
      expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
    });
  });

  it("reclaim runs scan+delete inside one BEGIN IMMEDIATE (owned), and joins the caller's transaction without opening a nested one", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const packed = fixtureLineageFromAnchors(hashesFor(1500), {
        lineIds: hashesFor(1500).map((_, i) => i + 1),
      });
      persistLineageChunks(db, packed);
      expect(chunkCount(db)).toBe(2);
      const execs: string[] = [];
      const dbProto = DatabaseSync.prototype as unknown as {
        exec: (sql: string) => unknown;
      };
      const originalExec = dbProto.exec;
      dbProto.exec = function patchedExec(this: unknown, sql: string) {
        execs.push(sql);
        return originalExec.call(this, sql);
      };
      try {
        const result = reclaimUnreferencedLineageChunks(db);
        expect(result.chunks).toBe(2);
        expect(execs.some((sql) => sql.startsWith("BEGIN IMMEDIATE"))).toBe(true);
        expect(chunkCount(db)).toBe(0);
        // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // Already-in-transaction arm: no nested BEGIN, caller's txn stays open.

        persistLineageChunks(db, packed);
        execs.length = 0;
        db.exec("BEGIN IMMEDIATE");
        execs.length = 0;
        expect(reclaimUnreferencedLineageChunks(db).chunks).toBe(2);
        expect(execs.some((sql) => sql.startsWith("BEGIN IMMEDIATE"))).toBe(false);
        const inTxn = (db as unknown as { isTransaction?: boolean }).isTransaction === true;
        expect(inTxn).toBe(true);
        db.exec("ROLLBACK");
      } finally {
        dbProto.exec = originalExec;
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — rollback restores the pre-BEGIN state: the second persist autocommitted before BEGIN, so its chunks survive the rolled-back reclaim.
      expect(chunkCount(db)).toBe(2);
    });
  });

  it("vacuum pricing falls back to expected chunk spans when the chunk-length listing fails", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const content = contentFor(1200);
      upsertSnapshot(store, {
        path: "/listing-fails.ts",
        snapshotHash: snapshotHashFor(content),
        lineCount: 1200,
        hashes: hashesFor(1200),
        content,
        lineIds: hashesFor(1200).map((_, i) => i + 1),
      });
      db.exec("DROP TABLE lineage_chunks");
      const result = vacuumSnapshots(db);
      expect(result.evicted).toBe(0);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — // Manifest (2 chunks x 8 bytes) + expected spans (1200 lines x 16 bytes).

      expect(result.totalBytes).toBe(16 + 1200 * 16);
    });
  });

  it("persistLineageChunks refuses packed input above SERVED_MAX_LINES", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const packed = new Uint8Array((SERVED_MAX_LINES + 1) * 16);
      expect(() => persistLineageChunks(store.db, packed)).toThrow(/SERVED_MAX_LINES/);
    });
  });
});

describe("round-3 remediation (#456)", () => {
  const hexOf = (bytes: Uint8Array): string =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

  it("skip-fetch byte-compares cached bytes: staged colliding chunk heals instead of silently aliasing", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 1200;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const firstHash = parseChunkManifest(manifest, count)![0]!;
      const original = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstHash) as { data: Uint8Array };
      const generation = (
        db.prepare("SELECT generation FROM snapshot_chunk_bytes WHERE id = 1").get() as {
          generation: number;
        }
      ).generation;
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — stage the post-race collision state: stored row and cache both hold different equal-length bytes under the manifest hash, stamped at the current generation.
      const colliding = Uint8Array.from(original.data);
      colliding[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(
        colliding,
        firstHash,
      );
      db.prepare("UPDATE snapshot_chunk_bytes SET generation = ? WHERE id = 1").run(generation);
      seedValidatedLineageChunk_TEST_ONLY(db, hexOf(firstHash), colliding, generation);
      expect(persistLineageChunks(db, packed, { manifest, lineCount: count })).toEqual(manifest);
      const healed = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstHash) as { data: Uint8Array };
      expect(healed.data).toEqual(original.data);
      expect(lineageChunkHash(healed.data)).toEqual(firstHash);
    });
  });

  it("validated-fetch stamps the pre-fetch generation: a writer committing mid-fetch misses skip-fetch", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 1200;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — clear the validated+assembled caches so assemble takes the cache-MISS fetch path (post-fetch stamp via rememberValidatedLineageChunk at the pre-fetch generation), not the memcmp cache-hit branch the warm persist cache would otherwise serve (round-4 refutability fix).
      clearValidatedLineageChunkCache(db);
      const firstHash = parseChunkManifest(manifest, count)![0]!;
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — bump the generation via a second connection after the fetch rows materialize but before validation stamps them.
      const rival = new DatabaseSync(hashStorePath(), { defensive: false } as never);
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
      const originalAll = stmtProto.all!;
      let bumped = false;
      stmtProto.all = function patchedAll(this: object, ...args: never[]) {
        const rows = originalAll.apply(this, args as never[]) as unknown[];
        const sql = statementSql.get(this);
        if (!bumped && sql?.includes("SELECT chunk_hash, data FROM lineage_chunks")) {
          bumped = true;
          rival
            .prepare("UPDATE lineage_chunks SET data = data WHERE chunk_hash = ?")
            .run(firstHash);
        }
        return rows;
      } as typeof originalAll;
      try {
        expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      } finally {
        dbProto.prepare = originalPrepare;
        stmtProto.all = originalAll;
        rival.close();
      }
      expect(bumped).toBe(true);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — stamps predate the bump, so the next persist must byte-fetch both chunks instead of skip-fetching on a post-tamper stamp.
      const probe = countChunkFetchesIn(db);
      try {
        persistLineageChunks(db, packed, { manifest, lineCount: count });
      } finally {
        probe.restore();
      }
      expect(probe.fetched).toHaveLength(2);
    });
  });

  it("rollback poisoning: healed-in-transaction stamps stay null and ABA generation return cannot alias the restored corrupt row", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 1200;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const firstHash = parseChunkManifest(manifest, count)![0]!;
      const original = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstHash) as { data: Uint8Array };
      const corrupt = Uint8Array.from(original.data);
      corrupt[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(corrupt, firstHash);
      db.exec("BEGIN IMMEDIATE");
      try {
        persistLineageChunks(db, packed, { manifest, lineCount: count });
      } finally {
        db.exec("ROLLBACK");
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — rollback restored the corrupt row and decremented the generation; two dummy inserts return it to the in-transaction end value (the ABA point).
      for (const fill of [9, 10]) {
        const dummy = new Uint8Array(16).fill(fill);
        db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          lineageChunkHash(dummy),
          dummy,
        );
      }
      expect(persistLineageChunks(db, packed, { manifest, lineCount: count })).toEqual(manifest);
      const healed = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstHash) as { data: Uint8Array };
      expect(healed.data).toEqual(original.data);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
    });
  });

  it("skip-fetch restamp rule: two consecutive warm edits both fetch zero chunk bytes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 5120;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const editOnce = (base: Uint8Array, baseManifest: Uint8Array, line: number): Uint8Array => {
        const changed = Uint8Array.from(base);
        changed[line * 16 + 4] ^= 0xff;
        const probe = countChunkFetchesIn(db);
        let changedManifest: Uint8Array;
        try {
          changedManifest = persistLineageChunks(db, changed, {
            manifest: baseManifest,
            lineCount: count,
          });
        } finally {
          probe.restore();
        }
        expect(probe.fetched).toEqual([]);
        expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
        return changedManifest;
      };
      const firstManifest = editOnce(packed, manifest, 2500);
      const firstChanged = Uint8Array.from(packed);
      firstChanged[2500 * 16 + 4] ^= 0xff;
      editOnce(firstChanged, firstManifest, 100);
    });
  });

  it("rollback ABA: high-water resets on generation decrease so consecutive warm edits after a rolled-back bump still skip-fetch", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 5120;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — explicit txn: insert a dummy chunk (trigger bumps the generation), observe the bumped generation via an assemble inside the txn (raises the high-water), then ROLLBACK restores the pre-txn generation below the high-water (round-4 ABA regression).
      db.exec("BEGIN IMMEDIATE");
      try {
        const dummy = new Uint8Array(16).fill(9);
        db.prepare("INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
          lineageChunkHash(dummy),
          dummy,
        );
        expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      } finally {
        db.exec("ROLLBACK");
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — Re-warm once: the first post-rollback generation read may ABA-clear stamps/assembled entries, but the high-water must reset so later reads do not re-clear.
      persistLineageChunks(db, packed, { manifest, lineCount: count });
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      const assembledProbe = countChunkFetchesIn(db);
      try {
        expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      } finally {
        assembledProbe.restore();
      }
      expect(assembledProbe.fetched).toEqual([]);
      const editOnce = (
        base: Uint8Array,
        baseManifest: Uint8Array,
        line: number,
      ): { changed: Uint8Array; changedManifest: Uint8Array } => {
        const changed = Uint8Array.from(base);
        changed[line * 16 + 4] ^= 0xff;
        const probe = countChunkFetchesIn(db);
        let changedManifest: Uint8Array;
        try {
          changedManifest = persistLineageChunks(db, changed, {
            manifest: baseManifest,
            lineCount: count,
          });
        } finally {
          probe.restore();
        }
        expect(probe.fetched).toEqual([]);
        expect(assembleChunkedLineageBytes(db, changedManifest, count)).toEqual(changed);
        return { changed, changedManifest };
      };
      const first = editOnce(packed, manifest, 2500);
      editOnce(first.changed, first.changedManifest, 100);
    });
  });

  it("same-length corrupt predecessor with a cold cache byte-compares and heals", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 1200;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      const firstHash = parseChunkManifest(manifest, count)![0]!;
      const original = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstHash) as { data: Uint8Array };
      const corrupt = Uint8Array.from(original.data);
      corrupt[500] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(corrupt, firstHash);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — a second connection has a cold validated-chunk cache, so skip-fetch cannot fire.
      const cold = new DatabaseSync(hashStorePath(), { defensive: false } as never);
      try {
        expect(persistLineageChunks(cold, packed, { manifest, lineCount: count })).toEqual(
          manifest,
        );
      } finally {
        cold.close();
      }
      const healed = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(firstHash) as { data: Uint8Array };
      expect(healed.data).toEqual(original.data);
    });
  });

  it("empty-span stat adoption leaves leases untouched (retirement defers, no full lineage needed)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/empty-span.ts";
      const count = 3000;
      const statKey = "stat-empty-span";
      const content = contentFor(count);
      const snapshotHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash,
          lineCount: count,
          hashes: hashesFor(count),
          content,
          lineIds: hashesFor(count).map((_, i) => i + 1),
        },
        { statKey },
      );
      db.prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      ).run("other-session", path, encodeAnchor(2499), 2500, "0", "other-hash", 2500, 1000);
      const committed = await adoptStatSnapshotFor(
        { path, statKey, snapshotHash },
        { retireLeases: true, leases: { sessionKey: "adopter", rows: [] } },
      );
      expect(committed).toBe(true);
      const retiredAt = (
        db
          .prepare("SELECT retired_at FROM served_leases WHERE session_id = ?")
          .get("other-session") as {
          retired_at: number | null;
        }
      ).retired_at;
      expect(retiredAt).toBeNull();
    });
  });

  it("retirement defers when absence cannot be proven: no resolver, and a corrupt out-of-page chunk under stat adoption", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/deferral.ts";
      const count = 3000;
      const statKey = "stat-deferral";
      const content = contentFor(count);
      const snapshotHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash,
          lineCount: count,
          hashes: hashesFor(count),
          content,
          lineIds: hashesFor(count).map((_, i) => i + 1),
        },
        { statKey },
      );
      const insertLease = db.prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      );
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — live line 2500 (chunk 2, outside the served first page) bound to another snapshot.
      insertLease.run(
        "other-session",
        path,
        encodeAnchor(2499),
        2500,
        "0",
        "other-hash",
        2500,
        1000,
      );
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — absent line_id bound to the other snapshot: retireable only on a complete-lineage proof.
      insertLease.run(
        "other-session-2",
        path,
        encodeAnchor(2999),
        999999,
        "0",
        "other-hash",
        3000,
        1000,
      );
      const retiredAt = (session: string) =>
        (
          db.prepare("SELECT retired_at FROM served_leases WHERE session_id = ?").get(session) as {
            retired_at: number | null;
          }
        ).retired_at;
      const manifest = (
        db
          .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_hash = ?")
          .get(snapshotHash) as {
          lineage: Uint8Array;
        }
      ).lineage;
      const range = assembleChunkedLineageRangeBytes(db, manifest, count, 0, 1024);
      expect(range).not.toBeNull();
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — no resolver (undefined): the out-of-range candidates cannot be proven absent, so retirement defers and touches nothing (round-4 deferral branch).
      retireAbsentLeasesInRange(db, path, snapshotHash, 2000, [range!]);
      expect(retiredAt("other-session")).toBeNull();
      expect(retiredAt("other-session-2")).toBeNull();
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — corrupt the out-of-page chunk (index 2 holds line 2500) while the served page (chunk 0) still validates: stat adoption commits, but the full-lineage resolver returns null and retirement defers instead of spuriously retiring.
      const thirdHash = parseChunkManifest(manifest, count)![2]!;
      const originalThird = db
        .prepare("SELECT data FROM lineage_chunks WHERE chunk_hash = ?")
        .get(thirdHash) as { data: Uint8Array };
      const corrupt = Uint8Array.from(originalThird.data);
      corrupt[100] ^= 0xff;
      db.prepare("UPDATE lineage_chunks SET data = ? WHERE chunk_hash = ?").run(corrupt, thirdHash);
      const committed = await adoptStatSnapshotFor(
        { path, statKey, snapshotHash },
        {
          retireLeases: true,
          leases: {
            sessionKey: "adopter",
            rows: [{ position: 100, hash: hashesFor(count)[100]! }],
          },
        },
      );
      expect(committed).toBe(true);
      expect(retiredAt("other-session")).toBeNull();
      expect(retiredAt("other-session-2")).toBeNull();
    });
  });

  it("out-of-band INSERT OR REPLACE drift is reconciled against SUM(length(data)) on reopen", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const count = 1200;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      const counter = (handle: DatabaseSync) =>
        handle.prepare("SELECT bytes, generation FROM snapshot_chunk_bytes WHERE id = 1").get() as {
          bytes: number;
          generation: number;
        };
      const before = counter(db);
      expect(before.bytes).toBe(chunkBytes(db));
      const firstHash = parseChunkManifest(manifest, count)![0]!;
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — REPLACE fires INSERT but not DELETE triggers, so the counter keeps the old length and adds the new one.
      db.prepare("INSERT OR REPLACE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)").run(
        firstHash,
        new Uint8Array(100).fill(5),
      );
      const drifted = counter(db);
      expect(drifted.bytes).toBe(before.bytes + 100);
      expect(drifted.bytes).not.toBe(chunkBytes(db));
      shutdownHashStore();
      const reopened = await loadHashStore();
      const repaired = counter(reopened.db);
      expect(repaired.bytes).toBe(chunkBytes(reopened.db));
      expect(repaired.generation).toBeGreaterThan(drifted.generation);
    });
  });
});

// Ref: https://github.com/Rianico/pi-better-edit/issues/483 — cheap lease-retirement pre-probe:
// Ref: https://github.com/Rianico/pi-better-edit/issues/483 — the unchanged-snapshot path must execute the LIMIT 1 probe and materialize/retire nothing, while every mismatch/deferral/failure path keeps the pre-existing full-scan semantics.
type LeaseSeedRow = {
  session: string;
  anchor: string;
  lineId: number | null;
  hash: string;
  retiredAt: number | null;
};
function seedLeases(db: DatabaseSync, path: string, rows: LeaseSeedRow[]): void {
  const insert = db.prepare(
    "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(row.session, path, row.anchor, row.lineId, "0", row.hash, 1, 1000, row.retiredAt);
  }
}
function leaseRetiredAt(db: DatabaseSync, session: string, anchor: string): number | null {
  return (
    db
      .prepare("SELECT retired_at FROM served_leases WHERE session_id = ? AND anchor = ?")
      .get(session, anchor) as {
      retired_at: number | null;
    }
  ).retired_at;
}
function spyLeaseRetireSql(opts?: { throwOnProbePrepare?: boolean; throwOnProbeGet?: boolean }): {
  probeGets: number;
  activeAllCalls: number;
  activeRows: number;
  retireRuns: number;
  restore: () => void;
} {
  const counters = { probeGets: 0, activeAllCalls: 0, activeRows: 0, retireRuns: 0 };
  const isProbe = (sql: string | undefined): boolean =>
    sql?.includes("SELECT 1 FROM served_leases") === true &&
    sql.includes("served_snapshot_hash !=");
  const statementSql = new WeakMap<object, string>();
  const dbProto = DatabaseSync.prototype as unknown as { prepare: (sql: string) => unknown };
  const originalPrepare = dbProto.prepare;
  dbProto.prepare = function patchedPrepare(this: unknown, sql: string) {
    if (opts?.throwOnProbePrepare === true && isProbe(sql)) throw new Error("probe prepare boom");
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
    const sql = statementSql.get(this);
    if (isProbe(sql)) {
      counters.probeGets++;
      if (opts?.throwOnProbeGet === true) throw new Error("probe get boom");
    }
    return originalGet.apply(this, args as never[]);
  } as typeof originalGet;
  const originalAll = stmtProto.all!;
  stmtProto.all = function patchedAll(this: object, ...args: never[]) {
    const rows = originalAll.apply(this, args as never[]) as unknown[];
    const sql = statementSql.get(this);
    if (sql?.includes("SELECT line_id, served_snapshot_hash FROM served_leases") === true) {
      counters.activeAllCalls++;
      counters.activeRows += rows.length;
    }
    return rows;
  } as typeof originalAll;
  const originalRun = stmtProto.run!;
  stmtProto.run = function patchedRun(this: object, ...args: never[]) {
    const sql = statementSql.get(this);
    if (
      sql?.startsWith("UPDATE served_leases SET retired_at") === true &&
      sql.includes("served_snapshot_hash !=")
    ) {
      counters.retireRuns++;
    }
    return originalRun.apply(this, args as never[]);
  } as typeof originalRun;
  return {
    ...counters,
    get probeGets() {
      return counters.probeGets;
    },
    get activeAllCalls() {
      return counters.activeAllCalls;
    },
    get activeRows() {
      return counters.activeRows;
    },
    get retireRuns() {
      return counters.retireRuns;
    },
    restore: () => {
      dbProto.prepare = originalPrepare;
      stmtProto.get = originalGet;
      stmtProto.all = originalAll;
      stmtProto.run = originalRun;
    },
  };
}
describe("lease-retirement pre-probe (#483)", () => {
  it("unchanged snapshot: LIMIT 1 probe runs, zero rows materialize, zero writes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-unchanged.ts";
      seedLeases(
        db,
        path,
        Array.from({ length: 2000 }, (_, i) => ({
          session: "s1",
          anchor: encodeAnchor(i),
          lineId: i + 1,
          hash: "snap-A",
          retiredAt: null,
        })),
      );
      const spy = spyLeaseRetireSql();
      const changesBefore = totalChanges(db);
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [new Uint8Array(0)]);
      } finally {
        spy.restore();
      }
      expect(spy.probeGets).toBe(1);
      expect(spy.activeAllCalls).toBe(0);
      expect(spy.activeRows).toBe(0);
      expect(spy.retireRuns).toBe(0);
      expect(totalChanges(db) - changesBefore).toBe(0);
    });
  });
  it("retired rows (any hash) trigger nothing and materialize nothing", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-retired.ts";
      seedLeases(
        db,
        path,
        Array.from({ length: 5 }, (_, i) => ({
          session: "s1",
          anchor: encodeAnchor(3000 + i),
          lineId: 9000 + i,
          hash: "other-hash",
          retiredAt: 123,
        })),
      );
      const spy = spyLeaseRetireSql();
      const changesBefore = totalChanges(db);
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [new Uint8Array(0)]);
      } finally {
        spy.restore();
      }
      expect(spy.probeGets).toBe(1);
      expect(spy.activeAllCalls).toBe(0);
      expect(spy.activeRows).toBe(0);
      expect(spy.retireRuns).toBe(0);
      expect(totalChanges(db) - changesBefore).toBe(0);
    });
  });
  it("mismatch: probe finds a row and the full path retires the proven-absent candidate", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-mismatch.ts";
      const count = 2000;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      seedLeases(db, path, [
        ...Array.from({ length: count }, (_, i) => ({
          session: "s1",
          anchor: encodeAnchor(i),
          lineId: i + 1,
          hash: "snap-A",
          retiredAt: null,
        })),
        {
          session: "s1",
          anchor: encodeAnchor(4000),
          lineId: 999999,
          hash: "other-hash",
          retiredAt: null,
        },
      ]);
      const spy = spyLeaseRetireSql();
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [packed], () => packed);
      } finally {
        spy.restore();
      }
      expect(spy.probeGets).toBe(1);
      expect(spy.activeAllCalls).toBe(1);
      expect(spy.activeRows).toBe(count + 1);
      expect(spy.retireRuns).toBe(1);
      expect(leaseRetiredAt(db, "s1", encodeAnchor(4000))).not.toBeNull();
      expect(leaseRetiredAt(db, "s1", encodeAnchor(0))).toBeNull();
    });
  });
  it("foreign-session mixed snapshot: all-session candidate retires, same-hash row untouched", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-foreign.ts";
      const count = 2000;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      seedLeases(db, path, [
        {
          session: "other-session",
          anchor: encodeAnchor(4100),
          lineId: 888888,
          hash: "other-hash",
          retiredAt: null,
        },
        {
          session: "other-session",
          anchor: encodeAnchor(4101),
          lineId: 1,
          hash: "snap-A",
          retiredAt: null,
        },
      ]);
      const spy = spyLeaseRetireSql();
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [packed], () => packed);
      } finally {
        spy.restore();
      }
      expect(spy.probeGets).toBe(1);
      expect(spy.activeRows).toBe(2);
      expect(leaseRetiredAt(db, "other-session", encodeAnchor(4100))).not.toBeNull();
      expect(leaseRetiredAt(db, "other-session", encodeAnchor(4101))).toBeNull();
    });
  });
  it("deferral unchanged: no resolver and null resolver both leave a live out-of-range candidate", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-defer.ts";
      const count = 3000;
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      seedLeases(db, path, [
        {
          session: "other-session",
          anchor: encodeAnchor(2499),
          lineId: 2500,
          hash: "other-hash",
          retiredAt: null,
        },
      ]);
      const range = assembleChunkedLineageRangeBytes(db, manifest, count, 0, 1024);
      expect(range).not.toBeNull();
      const spy = spyLeaseRetireSql();
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [range!]);
        expect(leaseRetiredAt(db, "other-session", encodeAnchor(2499))).toBeNull();
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [range!], () => null);
      } finally {
        spy.restore();
      }
      expect(spy.probeGets).toBe(2);
      expect(spy.activeRows).toBeGreaterThan(0);
      expect(spy.retireRuns).toBe(0);
      expect(leaseRetiredAt(db, "other-session", encodeAnchor(2499))).toBeNull();
    });
  });
  it("probe prepare error fails closed to the full scan with the baseline result", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-prepare-fails.ts";
      const packed = fixtureLineageFromAnchors(hashesFor(10), {
        lineIds: hashesFor(10).map((_, i) => i + 1),
      });
      seedLeases(db, path, [
        {
          session: "s1",
          anchor: encodeAnchor(4200),
          lineId: 999999,
          hash: "other-hash",
          retiredAt: null,
        },
      ]);
      const spy = spyLeaseRetireSql({ throwOnProbePrepare: true });
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [packed], () => packed);
      } finally {
        spy.restore();
      }
      expect(spy.activeAllCalls).toBe(1);
      expect(leaseRetiredAt(db, "s1", encodeAnchor(4200))).not.toBeNull();
    });
  });
  it("throwing probe execution fails closed to the full scan with the baseline result", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const path = "/probe-get-fails.ts";
      const packed = fixtureLineageFromAnchors(hashesFor(10), {
        lineIds: hashesFor(10).map((_, i) => i + 1),
      });
      seedLeases(db, path, [
        {
          session: "s1",
          anchor: encodeAnchor(4300),
          lineId: 999999,
          hash: "other-hash",
          retiredAt: null,
        },
      ]);
      const spy = spyLeaseRetireSql({ throwOnProbeGet: true });
      try {
        retireAbsentLeasesInRange(db, path, "snap-A", 2000, [packed], () => packed);
      } finally {
        spy.restore();
      }
      expect(spy.probeGets).toBe(1);
      expect(spy.activeAllCalls).toBe(1);
      expect(leaseRetiredAt(db, "s1", encodeAnchor(4300))).not.toBeNull();
    });
  });
});

// Ref: https://github.com/Rianico/pi-better-edit/issues/456 — round-3 tests probe chunk fetches through the same statement patch as the round-2 suite, parameterized by handle.
// Ref: https://github.com/Rianico/pi-better-edit/issues/456 — round-3 probe counts by row shape (a `data` byte column), not prepared-statement identity: chunk statements are cached per connection, so identity-based counting misses fetches through statements prepared before the probe.
function countChunkFetchesIn(_db: DatabaseSync): { fetched: number[]; restore: () => void } {
  const fetched: number[] = [];
  const stmtProto = StatementSync.prototype as unknown as Record<
    string,
    (...args: never[]) => unknown
  >;
  const originalGet = stmtProto.get!;
  stmtProto.get = function patchedGet(this: object, ...args: never[]) {
    const row = originalGet.apply(this, args as never[]) as { data?: Uint8Array } | undefined;
    if (row?.data instanceof Uint8Array) fetched.push(row.data.byteLength);
    return row;
  } as typeof originalGet;
  const originalAll = stmtProto.all!;
  stmtProto.all = function patchedAll(this: object, ...args: never[]) {
    const rows = originalAll.apply(this, args as never[]) as { data?: Uint8Array }[];
    for (const row of rows) if (row?.data instanceof Uint8Array) fetched.push(row.data.byteLength);
    return rows;
  } as typeof originalAll;
  return {
    fetched,
    restore: () => {
      stmtProto.get = originalGet;
      stmtProto.all = originalAll;
    },
  };
}
