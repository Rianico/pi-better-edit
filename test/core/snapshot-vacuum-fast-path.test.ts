import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import {
  SNAPSHOT_COMMITTED_BYTES_TABLE,
  hashStorePath,
  loadHashStore,
  shutdownHashStore,
} from "../../src/hash-store";
import { snapshotHashFor, upsertSnapshotsFor, vacuumSnapshots } from "../../src/snapshot-store";
import { ANCHOR_GENERATION } from "../../src/hashline/canon-epoch.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { getWritableTempRoot } from "../support/fixtures";

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function withTempHome(run: () => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-vacuum-fast-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("XDG_STATE_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run();
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

function seedRow(
  db: DatabaseSync,
  path: string,
  hash: string,
  lineCount: number,
  createdAt: number,
  lineageBytes: number,
  committed = 1,
): number {
  const result = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage) " +
        "VALUES (?, ?, ?, ?, ?, ?, zeroblob(?))",
    )
    .run(path, hash, lineCount, createdAt, committed, ANCHOR_GENERATION, lineageBytes);
  return Number(result.lastInsertRowid);
}

function counterBytes(db: DatabaseSync): number {
  return (
    db.prepare("SELECT bytes FROM snapshot_committed_bytes WHERE id = 1").get() as {
      bytes: number;
    }
  ).bytes;
}

type ExecutedSql = { sql: string; method: string };

async function withSqlTrace(run: (events: ExecutedSql[]) => Promise<void>): Promise<void> {
  const events: ExecutedSql[] = [];
  const statementSql = new WeakMap<object, string>();
  const dbProto = DatabaseSync.prototype as unknown as {
    prepare: (sql: string) => unknown;
  };
  const originalPrepare = dbProto.prepare;
  dbProto.prepare = function patchedPrepare(this: unknown, sql: string) {
    const statement = originalPrepare.call(this, sql);
    if (statement !== null && typeof statement === "object") {
      statementSql.set(statement, sql);
    }
    return statement;
  };
  const statementProto = StatementSync.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const originals = new Map<string, (...args: unknown[]) => unknown>();
  for (const method of ["all", "get", "run"] as const) {
    const original = statementProto[method]!;
    originals.set(method, original);
    statementProto[method] = function patchedMethod(this: object, ...args: unknown[]) {
      const value = original.apply(this, args);
      const sql = statementSql.get(this);
      if (sql !== undefined) events.push({ sql, method });
      return value;
    };
  }
  try {
    await run(events);
  } finally {
    dbProto.prepare = originalPrepare;
    for (const [method, original] of originals) statementProto[method] = original;
  }
}

function fastTotalBytes(db: DatabaseSync, protectId: number): number {
  return vacuumSnapshots(db, { protectSnapshotIds: [protectId] }).totalBytes;
}

describe("vacuum committed-byte counter and fast path (#396)", () => {
  it("skips the full snapshot listing and pin probe for an under-budget inserted snapshot", async () => {
    await withTempHome(async () => {
      await withSqlTrace(async (events) => {
        const store = await loadHashStore();
        seedRow(store.db, "/existing.ts", "existing-hash", 1, 1000, 16);
        events.length = 0;

        await upsertSnapshotsFor([
          {
            descriptor: {
              path: "/fresh.ts",
              snapshotHash: snapshotHashFor("fresh\n"),
              lineCount: 1,
              hashes: ["AAAA"],
              content: "fresh\n",
            },
          },
        ]);

        const sql = events.map((event) => event.sql);
        expect(sql.some((text) => text.includes(SNAPSHOT_COMMITTED_BYTES_TABLE))).toBe(true);
        expect(
          sql.some((text) => text.includes("COUNT(*) AS n FROM file_snapshots WHERE path = ?")),
        ).toBe(true);
        expect(sql.some((text) => text.includes("length(lineage) AS lineage_bytes"))).toBe(false);
        expect(sql.some((text) => text.includes("SELECT DISTINCT fs.snapshot_id"))).toBe(false);
      });
    });
  });

  it("enforces per-path retention on an under-budget store instead of a global-only fast path", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      for (let index = 0; index < 10; index++) {
        seedRow(db, "/same.ts", `same-${index}`, 1, 1000 + index, 16);
      }
      const insertedId = seedRow(db, "/same.ts", "same-10", 1, 2000, 16);

      const result = vacuumSnapshots(db, { protectSnapshotIds: [insertedId] });

      expect(result.evicted).toBe(1);
      expect(result.totalBytes).toBe(160);
      const remaining = (
        db
          .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at")
          .all("/same.ts") as { snapshot_hash: string }[]
      ).map((row) => row.snapshot_hash);
      expect(remaining).toEqual(Array.from({ length: 10 }, (_, index) => `same-${index + 1}`));
      expect(counterBytes(db)).toBe(160);
    });
  });

  it("enforces tighter per-path retention from newest lineage bytes for a protected insert", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const lineageBytes = 3_670_016;
      const lineCount = lineageBytes / 16;
      for (let index = 0; index < 3; index++) {
        seedRow(db, "/big-path.ts", `big-${index}`, lineCount, 1000 + index, lineageBytes);
      }
      const newestId = seedRow(db, "/big-path.ts", "big-3", lineCount, 1003, lineageBytes);

      const result = vacuumSnapshots(db, { protectSnapshotIds: [newestId] });

      expect(result.evicted).toBe(2);
      expect(result.totalBytes).toBe(2 * lineageBytes);
      expect(counterBytes(db)).toBe(2 * lineageBytes);
      const remaining = (
        db
          .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at")
          .all("/big-path.ts") as { snapshot_hash: string }[]
      ).map((row) => row.snapshot_hash);
      expect(remaining).toEqual(["big-2", "big-3"]);
    });
  });

  it("keeps protected snapshots during per-path eviction", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const protectedId = seedRow(db, "/same.ts", "same-protected", 1, 500, 16);
      for (let index = 0; index < 10; index++) {
        seedRow(db, "/same.ts", `same-${index}`, 1, 1000 + index, 16);
      }

      const result = vacuumSnapshots(db, { protectSnapshotIds: [protectedId] });

      expect(result.evicted).toBe(1);
      const remaining = (
        db
          .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at")
          .all("/same.ts") as { snapshot_hash: string }[]
      ).map((row) => row.snapshot_hash);
      expect(remaining).toEqual([
        "same-protected",
        ...Array.from({ length: 9 }, (_, index) => `same-${index + 1}`),
      ]);
    });
  });

  it("maintains the committed-byte counter across raw SQL connections and rollbacks", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const raw = new DatabaseSync(hashStorePath(), { timeout: 250 });
      try {
        const insert = raw.prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage) " +
            "VALUES (?, ?, ?, ?, ?, ?, zeroblob(?))",
        );
        const first = insert.run("/raw-a.ts", "raw-a", 1, 1000, 1, ANCHOR_GENERATION, 48);
        const idA = Number(first.lastInsertRowid);
        expect(fastTotalBytes(store.db, idA)).toBe(48);

        const second = insert.run("/raw-b.ts", "raw-b", 1, 1001, 0, ANCHOR_GENERATION, 64);
        const idB = Number(second.lastInsertRowid);
        expect(fastTotalBytes(store.db, idA)).toBe(48);

        raw
          .prepare("UPDATE file_snapshots SET lineage = zeroblob(128) WHERE snapshot_id = ?")
          .run(idA);
        expect(fastTotalBytes(store.db, idA)).toBe(128);

        raw.prepare("UPDATE file_snapshots SET committed = 1 WHERE snapshot_id = ?").run(idB);
        expect(fastTotalBytes(store.db, idA)).toBe(192);

        raw.prepare("UPDATE file_snapshots SET committed = 0 WHERE snapshot_id = ?").run(idA);
        expect(fastTotalBytes(store.db, idB)).toBe(64);

        raw
          .prepare(
            "UPDATE file_snapshots SET committed = 0, lineage = zeroblob(256) WHERE snapshot_id = ?",
          )
          .run(idB);
        expect(counterBytes(store.db)).toBe(0);
        raw
          .prepare(
            "UPDATE file_snapshots SET committed = 1, lineage = zeroblob(96) WHERE snapshot_id = ?",
          )
          .run(idB);
        expect(fastTotalBytes(store.db, idB)).toBe(96);

        raw.exec("BEGIN IMMEDIATE");
        insert.run("/raw-c.ts", "raw-c", 1, 1002, 1, ANCHOR_GENERATION, 512);
        raw.exec("ROLLBACK");
        expect(fastTotalBytes(store.db, idB)).toBe(96);

        raw.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(idB);
        expect(counterBytes(store.db)).toBe(0);
      } finally {
        raw.close();
      }
    });
  });

  it("backfills the counter and provisions triggers when an older store reopens", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      seedRow(db, "/legacy-a.ts", "legacy-a", 1, 1000, 32);
      seedRow(db, "/legacy-b.ts", "legacy-b", 1, 1001, 64, 0);
      seedRow(db, "/legacy-c.ts", "legacy-c", 1, 1002, 80);
      db.exec("DROP TRIGGER trg_snapshot_committed_bytes_insert");
      db.exec("DROP TRIGGER trg_snapshot_committed_bytes_delete");
      db.exec("DROP TRIGGER trg_snapshot_committed_bytes_update");
      db.exec("DROP TABLE snapshot_committed_bytes");
      shutdownHashStore();

      const reopened = await loadHashStore();
      expect(counterBytes(reopened.db)).toBe(112);
      const triggers = (
        reopened.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_snapshot_committed_bytes_%' ORDER BY name",
          )
          .all() as { name: string }[]
      ).map((row) => row.name);
      expect(triggers).toEqual([
        "trg_snapshot_committed_bytes_delete",
        "trg_snapshot_committed_bytes_insert",
        "trg_snapshot_committed_bytes_update",
      ]);
      const idC = (
        reopened.db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE snapshot_hash = 'legacy-c'")
          .get() as { snapshot_id: number }
      ).snapshot_id;
      const result = vacuumSnapshots(reopened.db, { protectSnapshotIds: [idC] });
      expect(result.evicted).toBe(0);
      expect(result.totalBytes).toBe(112);

      seedRow(reopened.db, "/legacy-d.ts", "legacy-d", 1, 1003, 16);
      expect(fastTotalBytes(reopened.db, idC)).toBe(128);
    });
  });

  it("heals missing or stale-body triggers and stale-low bytes on reopen", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      seedRow(db, "/heal-a.ts", "heal-a", 1, 1000, 32);
      seedRow(db, "/heal-b.ts", "heal-b", 1, 1001, 80);
      db.exec("DROP TRIGGER trg_snapshot_committed_bytes_delete");
      db.exec("DROP TRIGGER trg_snapshot_committed_bytes_insert");
      db.exec(
        "CREATE TRIGGER trg_snapshot_committed_bytes_insert AFTER INSERT ON file_snapshots BEGIN SELECT 1; END",
      );
      db.exec("UPDATE snapshot_committed_bytes SET bytes = 1 WHERE id = 1");
      shutdownHashStore();

      const reopened = await loadHashStore();
      expect(counterBytes(reopened.db)).toBe(112);
      const triggers = (
        reopened.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_snapshot_committed_bytes_%' ORDER BY name",
          )
          .all() as { name: string }[]
      ).map((row) => row.name);
      expect(triggers).toEqual([
        "trg_snapshot_committed_bytes_delete",
        "trg_snapshot_committed_bytes_insert",
        "trg_snapshot_committed_bytes_update",
      ]);
      seedRow(reopened.db, "/heal-c.ts", "heal-c", 1, 1002, 16);
      expect(counterBytes(reopened.db)).toBe(128);
      reopened.db.prepare("DELETE FROM file_snapshots WHERE snapshot_hash = 'heal-b'").run();
      expect(counterBytes(reopened.db)).toBe(48);
    });
  });

  it("reconciles a stale-low counter from the full-sweep total", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      seedRow(db, "/reconcile-a.ts", "reconcile-a", 1, 1000, 32);
      seedRow(db, "/reconcile-b.ts", "reconcile-b", 1, 1001, 80);
      db.exec("UPDATE snapshot_committed_bytes SET bytes = 1 WHERE id = 1");

      const result = vacuumSnapshots(db);

      expect(result.totalBytes).toBe(112);
      expect(counterBytes(db)).toBe(112);
      const idB = (
        db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE snapshot_hash = 'reconcile-b'")
          .get() as { snapshot_id: number }
      ).snapshot_id;
      expect(fastTotalBytes(db, idB)).toBe(112);
    });
  });

  it("orders newest lineage bytes by created_at and snapshot_id for retention", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const db = store.db;
      const large = 3_670_016;
      for (let index = 0; index < 3; index++) {
        seedRow(db, "/order.ts", `order-${index}`, 1, 1000 + index, 16);
      }
      const newestId = seedRow(db, "/order.ts", "order-3", large / 16, 1003, large);

      const result = vacuumSnapshots(db, { protectSnapshotIds: [newestId] });

      expect(result.evicted).toBe(2);
      expect(result.totalBytes).toBe(large + 16);
      const remaining = (
        db
          .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ? ORDER BY created_at")
          .all("/order.ts") as { snapshot_hash: string }[]
      ).map((row) => row.snapshot_hash);
      expect(remaining).toEqual(["order-2", "order-3"]);
    });
  });

  it("takes no write transaction on a healthy reopen", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      seedRow(store.db, "/healthy.ts", "healthy", 1, 1000, 48);
      shutdownHashStore();
      const recorded: string[] = [];
      const proto = DatabaseSync.prototype as unknown as { exec: (sql: string) => unknown };
      const originalExec = proto.exec;
      proto.exec = function patchedExec(this: unknown, sql: string) {
        recorded.push(sql);
        return originalExec.call(this, sql);
      };
      try {
        const reopened = await loadHashStore();
        expect(counterBytes(reopened.db)).toBe(48);
      } finally {
        proto.exec = originalExec;
      }
      expect(
        recorded.some((sql) =>
          /BEGIN IMMEDIATE|DROP TRIGGER|CREATE TRIGGER|UPDATE snapshot_committed_bytes/i.test(sql),
        ),
      ).toBe(false);
    });
  });

  it("defers the pin probe in a full sweep when the store is under budget and within retention", async () => {
    await withTempHome(async () => {
      await withSqlTrace(async (events) => {
        const store = await loadHashStore();
        seedRow(store.db, "/under.ts", "under", 1, 1000, 16);
        events.length = 0;

        const result = vacuumSnapshots(store.db);

        expect(result.evicted).toBe(0);
        expect(result.totalBytes).toBe(16);
        const sql = events.map((event) => event.sql);
        expect(sql.some((text) => text.includes("length(lineage) AS lineage_bytes"))).toBe(true);
        expect(sql.some((text) => text.includes("SELECT DISTINCT fs.snapshot_id"))).toBe(false);
      });
    });
  });
});
