/**
 * Ticket #420: old stores with the row-oriented `line_lineage` table migrate transactionally and
 * idempotently to packed `file_snapshots.lineage` blobs, preserving snapshots, numeric digests,
 * anchors, line IDs, leases, retired timestamps, undo pins, and served mirror rows. A failed
 * migration rolls back to the old schema and leaves the store reusable.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import {
  anchorsForSnapshotHash,
  getSnapshot,
  latestLineageFor,
  positionsByIdentity,
  snapshotHashFor,
} from "../../src/snapshot-store";
import { ANCHOR_GENERATION, canonDigest, rawDigest } from "../../src/hashline/hash-identity.js";
import { initHasher } from "../../src/hashline/hasher";
import { splitLines } from "../../src/utils";
import { getWritableTempRoot } from "../support/fixtures";
import { snapshotLineageRows } from "../support/lineage-fixture";

const PATH = "/migrated/file.ts";
const SESSION = "migration-session";
const NOW = 1_700_000_000_000;
const CONTENT_A = "alpha\nbravo\ncharlie\n";
const CONTENT_B = "alpha\nBRAVO\ncharlie\n";
const ANCHORS_A = ["Ab12", "Cd34", "Ef56"];
const ANCHORS_B = ["Ab12", "Gh78", "Ef56"];
const LINE_IDS_A = [42, 7, 99];
const LINE_IDS_B = [42, 8, 99];

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-lineage-migration-"));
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

function legacyStorePath(home: string): string {
  return join(home, ".local", "state", "pi-better-edit", "hash-store.sqlite");
}

const LEGACY_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE file_snapshots (
  snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  line_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  committed INTEGER NOT NULL DEFAULT 1,
  anchor_generation INTEGER NOT NULL DEFAULT 0,
  stat_key TEXT,
  UNIQUE (path, snapshot_hash)
);
CREATE INDEX idx_snapshots_created ON file_snapshots (created_at);
CREATE TABLE line_id_counters (path TEXT PRIMARY KEY, next_id INTEGER NOT NULL);
CREATE TABLE line_lineage (
  snapshot_id INTEGER NOT NULL,
  line_number INTEGER NOT NULL,
  line_id INTEGER NOT NULL,
  canon_hash TEXT NOT NULL,
  anchor TEXT NOT NULL,
  raw_hash TEXT,
  PRIMARY KEY (snapshot_id, line_number),
  FOREIGN KEY (snapshot_id) REFERENCES file_snapshots(snapshot_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_lineage_snapshot_line_id ON line_lineage (snapshot_id, line_id);
CREATE TABLE served_leases (
  session_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  anchor TEXT NOT NULL,
  line_id INTEGER NOT NULL,
  canon_hash TEXT NOT NULL,
  served_snapshot_hash TEXT NOT NULL,
  served_line_number INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retired_at INTEGER,
  PRIMARY KEY (session_id, file_path, anchor)
);
CREATE TABLE served_session_meta (
  session_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  reported TEXT,
  outline_folds TEXT,
  hashes TEXT,
  blocked_hashes TEXT,
  epoch_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, file_path)
);
CREATE TABLE file_undo (
  path TEXT NOT NULL,
  session_id TEXT,
  content TEXT NOT NULL,
  bom TEXT NOT NULL,
  ending TEXT NOT NULL,
  effective_ending TEXT,
  pre_image_mixed INTEGER,
  hashes TEXT NOT NULL,
  result_content TEXT NOT NULL,
  snapshot_hash TEXT,
  transaction_id TEXT,
  raw_pre TEXT,
  anchor_generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
);
`;

interface LegacyIds {
  snapshotA: number;
  snapshotB: number;
  hashA: string;
  hashB: string;
}

function createLegacyStore(home: string, options: { failMigration?: boolean } = {}): LegacyIds {
  const path = legacyStorePath(home);
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { defensive: false } as never);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(LEGACY_DDL);
    db.prepare("INSERT INTO meta (key, value) VALUES ('version', '14')").run();
    db.prepare("INSERT INTO meta (key, value) VALUES ('store_stamp', '1:14:4:2:3')").run();
    db.exec("PRAGMA user_version = 14");

    const hashA = snapshotHashFor(CONTENT_A);
    const hashB = snapshotHashFor(CONTENT_B);
    const insertSnapshot = db.prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation) " +
        "VALUES (?, ?, ?, ?, 1, ?)",
    );
    const snapshotA = Number(
      insertSnapshot.run(PATH, hashA, splitLines(CONTENT_A).length, NOW - 2000, ANCHOR_GENERATION)
        .lastInsertRowid,
    );
    const snapshotB = Number(
      insertSnapshot.run(PATH, hashB, splitLines(CONTENT_B).length, NOW - 1000, ANCHOR_GENERATION)
        .lastInsertRowid,
    );
    db.prepare("INSERT INTO line_id_counters (path, next_id) VALUES (?, 120)").run(PATH);

    const insertLine = db.prepare(
      "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
    );
    const linesA = splitLines(CONTENT_A);
    for (let i = 0; i < linesA.length; i++) {
      insertLine.run(
        snapshotA,
        i + 1,
        LINE_IDS_A[i]!,
        canonDigest(linesA[i]!),
        i === 1 ? null : rawDigest(linesA[i]!),
        ANCHORS_A[i]!,
      );
    }
    const linesB = splitLines(CONTENT_B);
    for (let i = 0; i < linesB.length; i++) {
      insertLine.run(
        snapshotB,
        i + 1,
        LINE_IDS_B[i]!,
        canonDigest(linesB[i]!),
        rawDigest(linesB[i]!),
        ANCHORS_B[i]!,
      );
    }

    const insertLease = db.prepare(
      "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
        "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insertLease.run(
      SESSION,
      PATH,
      ANCHORS_B[0]!,
      LINE_IDS_B[0]!,
      canonDigest(linesB[0]!),
      hashB,
      1,
      NOW - 500,
      null,
    );
    insertLease.run(
      SESSION,
      PATH,
      ANCHORS_A[1]!,
      LINE_IDS_A[1]!,
      canonDigest(linesA[1]!),
      hashA,
      2,
      NOW - 1500,
      NOW - 700,
    );
    db.prepare(
      "INSERT INTO file_undo (path, session_id, content, bom, ending, hashes, result_content, " +
        "snapshot_hash, updated_at) VALUES (?, ?, ?, '', '\\n', ?, ?, ?, ?)",
    ).run(PATH, SESSION, CONTENT_A, JSON.stringify(ANCHORS_A), CONTENT_B, hashA, NOW - 400);
    db.prepare(
      "INSERT INTO served_session_meta (session_id, file_path, reported, hashes, epoch_id, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?)",
    ).run(SESSION, PATH, '["Ab12"]', JSON.stringify(ANCHORS_B), "epoch-1", Date.now());

    if (options.failMigration) {
      db.exec(
        "CREATE TRIGGER migration_failure BEFORE UPDATE ON file_snapshots " +
          "BEGIN SELECT RAISE(ABORT, 'induced migration failure'); END",
      );
    }
    return { snapshotA, snapshotB, hashA, hashB };
  } finally {
    db.close();
  }
}

function expectPreserved(store: Awaited<ReturnType<typeof loadHashStore>>, ids: LegacyIds): void {
  expect(getSnapshot(store, PATH, CONTENT_A)).toEqual(ANCHORS_A);
  expect(getSnapshot(store, PATH, CONTENT_B)).toEqual(ANCHORS_B);
  expect(positionsByIdentity(store, PATH, CONTENT_A)).toEqual(
    new Map([
      [42, 1],
      [7, 2],
      [99, 3],
    ]),
  );
  expect(latestLineageFor(store, PATH)?.map((row) => row.lineId)).toEqual(LINE_IDS_B);
  expect(latestLineageFor(store, PATH)?.map((row) => row.anchor)).toEqual(ANCHORS_B);

  const rowsA = snapshotLineageRows(store.db, ids.snapshotA);
  expect(rowsA.map((row) => row.lineId)).toEqual(LINE_IDS_A);
  expect(rowsA.map((row) => row.anchor)).toEqual(ANCHORS_A);
  expect(rowsA.map((row) => String(row.canonHash))).toEqual(
    splitLines(CONTENT_A).map((line) => canonDigest(line)),
  );
  expect(rowsA[1]!.rawHash).toBeNull();
  expect(String(rowsA[0]!.rawHash)).toBe(rawDigest("alpha"));
  expect(rowsA[2]!.rawHash).toBe(Number(rawDigest("charlie")));
  expect(snapshotLineageRows(store.db, ids.snapshotB).map((row) => row.lineId)).toEqual(LINE_IDS_B);

  const leases = store.db
    .prepare(
      "SELECT anchor, line_id, retired_at, updated_at FROM served_leases " +
        "WHERE session_id = ? AND file_path = ? ORDER BY anchor ASC",
    )
    .all(SESSION, PATH) as unknown as {
    anchor: string;
    line_id: number;
    retired_at: number | null;
    updated_at: number;
  }[];
  expect(leases).toEqual([
    { anchor: ANCHORS_B[0], line_id: LINE_IDS_B[0], retired_at: null, updated_at: NOW - 500 },
    { anchor: ANCHORS_A[1], line_id: LINE_IDS_A[1], retired_at: NOW - 700, updated_at: NOW - 1500 },
  ]);
  expect(
    store.db
      .prepare("SELECT snapshot_hash, session_id, hashes FROM file_undo WHERE path = ?")
      .get(PATH),
  ).toEqual({ snapshot_hash: ids.hashA, session_id: SESSION, hashes: JSON.stringify(ANCHORS_A) });
  expect(
    store.db
      .prepare(
        "SELECT reported, hashes, epoch_id FROM served_session_meta WHERE session_id = ? AND file_path = ?",
      )
      .get(SESSION, PATH),
  ).toEqual({
    reported: '["Ab12"]',
    hashes: JSON.stringify(ANCHORS_B),
    epoch_id: "epoch-1",
  });
  expect(
    (
      store.db.prepare("SELECT next_id FROM line_id_counters WHERE path = ?").get(PATH) as {
        next_id: number;
      }
    ).next_id,
  ).toBe(120);
  expect(
    store.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'",
      )
      .get(),
  ).toEqual({ n: 0 });
}

describe("packed snapshot lineage migration (#420)", () => {
  it("migrates an old row-oriented store preserving snapshots, identities, leases, undo pins, and mirror rows", async () => {
    await withTempHome(async (home) => {
      const ids = createLegacyStore(home);
      const store = await loadHashStore();
      expectPreserved(store, ids);
      expect(await anchorsForSnapshotHash(PATH, ids.hashA)).toEqual(ANCHORS_A);
      expect(
        (
          store.db
            .prepare("SELECT length(lineage) AS n FROM file_snapshots WHERE snapshot_id = ?")
            .get(ids.snapshotA) as { n: number }
        ).n,
      ).toBe(3 * 16);
    });
  });

  it("is idempotent across repeated opens and preserves the same packed bytes", async () => {
    await withTempHome(async (home) => {
      const ids = createLegacyStore(home);
      const first = await loadHashStore();
      const blobA = (
        first.db
          .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_id = ?")
          .get(ids.snapshotA) as { lineage: Uint8Array }
      ).lineage;
      shutdownHashStore();
      const second = await loadHashStore();
      const blobA2 = (
        second.db
          .prepare("SELECT lineage FROM file_snapshots WHERE snapshot_id = ?")
          .get(ids.snapshotA) as { lineage: Uint8Array }
      ).lineage;
      expect(Array.from(blobA2)).toEqual(Array.from(blobA));
      expectPreserved(second, ids);
    });
  });

  it("rolls back on migration failure and leaves the old store usable", async () => {
    await withTempHome(async (home) => {
      const ids = createLegacyStore(home, { failMigration: true });
      await expect(loadHashStore()).rejects.toThrow(/induced migration failure/);
      const raw = new DatabaseSync(legacyStorePath(home), { defensive: false } as never);
      try {
        expect(
          (
            raw
              .prepare(
                "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'",
              )
              .get() as { n: number }
          ).n,
        ).toBe(1);
        const cols = raw.prepare("PRAGMA table_info(file_snapshots)").all() as { name: string }[];
        expect(cols.map((row) => row.name)).not.toContain("lineage");
        expect(
          (raw.prepare("SELECT COUNT(*) AS n FROM line_lineage").get() as { n: number }).n,
        ).toBe(6);
        expect(
          (raw.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as { n: number }).n,
        ).toBe(2);
        expect(
          (raw.prepare("SELECT COUNT(*) AS n FROM served_leases").get() as { n: number }).n,
        ).toBe(2);
        raw.exec("DROP TRIGGER migration_failure");
      } finally {
        raw.close();
      }
      const reopened = await loadHashStore();
      expectPreserved(reopened, ids);
    });
  });
});
