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
import { getServed } from "../../src/served-session/session.js";
import {
  anchorsForSnapshotHash,
  getSnapshot,
  latestLineageFor,
  positionsByIdentity,
  snapshotHashFor,
  snapshotIOFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import {
  ANCHOR_GENERATION,
  canonDigest,
  defaultHashIdentity,
  rawDigest,
} from "../../src/hashline/hash-identity.js";
import { initHasher } from "../../src/hashline/hasher";
import { splitLines } from "../../src/utils";
import { getWritableTempRoot, readDiagnostics } from "../support/fixtures";
import { snapshotLineageRows } from "../support/lineage-fixture";

const PATH = "/migrated/file.ts";
const EMPTY_PATH = "/migrated/empty.ts";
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

function legacyDdl(options: LegacyStoreOptions): string {
  const rawHashColumn = options.omitRawHashColumn === true ? "" : "  raw_hash TEXT,\n";
  const primaryKey =
    options.lineLineageWithoutPrimaryKey === true
      ? ""
      : ",\n  PRIMARY KEY (snapshot_id, line_number)";
  return `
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
${rawHashColumn}  FOREIGN KEY (snapshot_id) REFERENCES file_snapshots(snapshot_id) ON DELETE CASCADE${primaryKey}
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
}

interface LegacyStoreOptions {
  failMigration?: boolean;
  omitRawHashColumn?: boolean;
  lineLineageWithoutPrimaryKey?: boolean;
  includeEmptySnapshot?: boolean;
}

interface LegacyIds {
  snapshotA: number;
  snapshotB: number;
  hashA: string;
  hashB: string;
  emptySnapshot?: number;
  emptyPath?: string;
}

function createLegacyStore(home: string, options: LegacyStoreOptions = {}): LegacyIds {
  const path = legacyStorePath(home);
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { defensive: false } as never);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(legacyDdl(options));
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
    const emptySnapshot = options.includeEmptySnapshot
      ? Number(
          insertSnapshot.run(EMPTY_PATH, snapshotHashFor(""), 0, NOW - 1500, ANCHOR_GENERATION)
            .lastInsertRowid,
        )
      : undefined;
    db.prepare("INSERT INTO line_id_counters (path, next_id) VALUES (?, 120)").run(PATH);

    const insertLine =
      options.omitRawHashColumn === true
        ? db.prepare(
            "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, anchor) " +
              "VALUES (?, ?, ?, ?, ?)",
          )
        : db.prepare(
            "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor) " +
              "VALUES (?, ?, ?, ?, ?, ?)",
          );
    const linesA = splitLines(CONTENT_A);
    for (let i = 0; i < linesA.length; i++) {
      if (options.omitRawHashColumn === true) {
        insertLine.run(snapshotA, i + 1, LINE_IDS_A[i]!, canonDigest(linesA[i]!), ANCHORS_A[i]!);
      } else {
        insertLine.run(
          snapshotA,
          i + 1,
          LINE_IDS_A[i]!,
          canonDigest(linesA[i]!),
          i === 1 ? null : rawDigest(linesA[i]!),
          ANCHORS_A[i]!,
        );
      }
    }
    const linesB = splitLines(CONTENT_B);
    for (let i = 0; i < linesB.length; i++) {
      if (options.omitRawHashColumn === true) {
        insertLine.run(snapshotB, i + 1, LINE_IDS_B[i]!, canonDigest(linesB[i]!), ANCHORS_B[i]!);
      } else {
        insertLine.run(
          snapshotB,
          i + 1,
          LINE_IDS_B[i]!,
          canonDigest(linesB[i]!),
          rawDigest(linesB[i]!),
          ANCHORS_B[i]!,
        );
      }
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
          "WHEN (SELECT COUNT(*) FROM file_snapshots WHERE lineage IS NOT NULL) >= 1 " +
          "BEGIN SELECT RAISE(ABORT, 'induced migration failure'); END",
      );
    }
    return {
      snapshotA,
      snapshotB,
      hashA,
      hashB,
      ...(emptySnapshot !== undefined ? { emptySnapshot } : {}),
      ...(options.includeEmptySnapshot ? { emptyPath: EMPTY_PATH } : {}),
    };
  } finally {
    db.close();
  }
}

function expectPreserved(
  store: Awaited<ReturnType<typeof loadHashStore>>,
  ids: LegacyIds,
  options: { legacyRawHashes?: boolean } = {},
): void {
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
  if (options.legacyRawHashes === false) {
    expect(rowsA.map((row) => row.rawHash)).toEqual([null, null, null]);
  } else {
    expect(rowsA[1]!.rawHash).toBeNull();
    expect(String(rowsA[0]!.rawHash)).toBe(rawDigest("alpha"));
    expect(rowsA[2]!.rawHash).toBe(Number(rawDigest("charlie")));
  }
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
        "SELECT reported, hashes, mirror_mode, epoch_id FROM served_session_meta WHERE session_id = ? AND file_path = ?",
      )
      .get(SESSION, PATH),
  ).toEqual({
    reported: '["Ab12"]',
    hashes: null,
    mirror_mode: "dense",
    epoch_id: "epoch-1",
  });
  expect(getServed(store, SESSION, PATH)).toEqual(ANCHORS_B);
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

  it("migrates an empty snapshot to an empty packed lineage blob that reads as a miss until rebuilt", async () => {
    await withTempHome(async (home) => {
      const ids = createLegacyStore(home, { includeEmptySnapshot: true });
      const store = await loadHashStore();
      expectPreserved(store, ids);
      const row = store.db
        .prepare("SELECT lineage, length(lineage) AS n FROM file_snapshots WHERE snapshot_id = ?")
        .get(ids.emptySnapshot!) as { lineage: Uint8Array | null; n: number | null };
      expect(row.lineage).not.toBeNull();
      expect(row.n).toBe(0);
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the migrated 0-line empty row is a miss, never a hit: content "" walks one empty line, so line_count 0 disagrees with the content and lookupSnapshotRow rejects it (#453); the miss must not delete the row, materialization owns replacement.
      expect(getSnapshot(store, ids.emptyPath!, "")).toBeUndefined();
      const missed = store.db
        .prepare("SELECT length(lineage) AS n FROM file_snapshots WHERE snapshot_id = ?")
        .get(ids.emptySnapshot!) as { n: number | null };
      expect(missed.n).toBe(0);
      expect(latestLineageFor(store, ids.emptyPath!)).toBeUndefined();
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the production rebuild path (hashesFor miss -> fresh 1-line allocation -> materialize) replaces the 0-line row with a valid 1-line row the lookup now hits.
      const rebuilt = await defaultHashIdentity.hashesFor("", {
        path: ids.emptyPath!,
        snapshotIO: snapshotIOFor(store),
      });
      expect(rebuilt).toHaveLength(1);
      expect(getSnapshot(store, ids.emptyPath!, "")).toEqual(rebuilt);
      const healed = store.db
        .prepare(
          "SELECT line_count, length(lineage) AS n FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
        )
        .get(ids.emptyPath!, snapshotHashFor("")) as { line_count: number; n: number | null };
      expect(healed.line_count).toBe(1);
      expect(healed.n).toBe(16);
      expect(latestLineageFor(store, ids.emptyPath!)).toHaveLength(1);
    });
  });

  it("migrates legacy rows whose raw_hash column is absent", async () => {
    await withTempHome(async (home) => {
      const ids = createLegacyStore(home, { omitRawHashColumn: true });
      const store = await loadHashStore();
      expectPreserved(store, ids, { legacyRawHashes: false });
      expect(latestLineageFor(store, PATH)?.every((row) => row.rawHash === undefined)).toBe(true);
    });
  });

  type LegacyCorruption =
    | "bad-anchor"
    | "non-ascii-anchor"
    | "bad-canon"
    | "out-of-range-canon"
    | "bad-raw"
    | "bad-line-id"
    | "non-contiguous"
    | "extra-row"
    | "missing-rows"
    | "duplicate-line";

  function corruptLegacySnapshot(home: string, corruption: LegacyCorruption): LegacyIds {
    const ids = createLegacyStore(home, {
      lineLineageWithoutPrimaryKey: corruption === "duplicate-line",
    });
    const db = new DatabaseSync(legacyStorePath(home), { defensive: false } as never);
    try {
      switch (corruption) {
        case "bad-anchor":
          db.prepare(
            "UPDATE line_lineage SET anchor = ? WHERE snapshot_id = ? AND line_number = 1",
          ).run("ZZ!!", ids.snapshotB);
          break;
        case "non-ascii-anchor":
          db.prepare(
            "UPDATE line_lineage SET anchor = ? WHERE snapshot_id = ? AND line_number = 1",
          ).run("Ab\u00e91", ids.snapshotB);
          break;
        case "bad-canon":
          db.prepare(
            "UPDATE line_lineage SET canon_hash = ? WHERE snapshot_id = ? AND line_number = 1",
          ).run("not-decimal", ids.snapshotB);
          break;
        case "out-of-range-canon":
          db.prepare(
            "UPDATE line_lineage SET canon_hash = ? WHERE snapshot_id = ? AND line_number = 1",
          ).run("4294967296", ids.snapshotB);
          break;
        case "bad-raw":
          db.prepare(
            "UPDATE line_lineage SET raw_hash = ? WHERE snapshot_id = ? AND line_number = 1",
          ).run("not-decimal", ids.snapshotB);
          break;
        case "bad-line-id":
          db.prepare(
            "UPDATE line_lineage SET line_id = ? WHERE snapshot_id = ? AND line_number = 1",
          ).run(-1, ids.snapshotB);
          break;
        case "non-contiguous":
          db.prepare("DELETE FROM line_lineage WHERE snapshot_id = ? AND line_number = 2").run(
            ids.snapshotB,
          );
          break;
        case "extra-row":
          db.prepare(
            "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor) " +
              "VALUES (?, ?, ?, ?, ?, ?)",
          ).run(ids.snapshotB, 4, 1004, canonDigest("x"), rawDigest("x"), "Ab12");
          break;
        case "missing-rows":
          db.prepare("DELETE FROM line_lineage WHERE snapshot_id = ?").run(ids.snapshotB);
          break;
        case "duplicate-line":
          db.prepare(
            "INSERT INTO line_lineage (snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor) " +
              "VALUES (?, ?, ?, ?, ?, ?)",
          ).run(ids.snapshotB, 2, 1004, canonDigest("bravo"), rawDigest("bravo"), "Gh78");
          break;
      }
    } finally {
      db.close();
    }
    return ids;
  }

  it.each([
    "bad-anchor",
    "non-ascii-anchor",
    "bad-canon",
    "out-of-range-canon",
    "bad-raw",
    "bad-line-id",
    "non-contiguous",
    "extra-row",
    "missing-rows",
    "duplicate-line",
  ] as const)(
    "quarantines only the snapshot with corrupt legacy %s rows and keeps healthy snapshots",
    async (corruption) => {
      await withTempHome(async (home) => {
        const ids = corruptLegacySnapshot(home, corruption);
        const store = await loadHashStore();

        expect(getSnapshot(store, PATH, CONTENT_A)).toEqual(ANCHORS_A);
        expect(getSnapshot(store, PATH, CONTENT_B)).toBeUndefined();
        expect(positionsByIdentity(store, PATH, CONTENT_A)).toEqual(
          new Map([
            [42, 1],
            [7, 2],
            [99, 3],
          ]),
        );
        expect(latestLineageFor(store, PATH)?.map((row) => row.lineId)).toEqual(LINE_IDS_A);

        const snapshots = store.db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
          .all(PATH) as { snapshot_id: number }[];
        expect(snapshots.map((row) => row.snapshot_id)).toEqual([ids.snapshotA]);
        const leases = store.db
          .prepare(
            "SELECT served_snapshot_hash FROM served_leases WHERE file_path = ? ORDER BY served_snapshot_hash",
          )
          .all(PATH) as { served_snapshot_hash: string }[];
        expect(leases.map((row) => row.served_snapshot_hash)).not.toContain(ids.hashB);
        expect(leases.map((row) => row.served_snapshot_hash)).toContain(ids.hashA);
        expect(
          (
            store.db
              .prepare(
                "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'line_lineage'",
              )
              .get() as { n: number }
          ).n,
        ).toBe(0);
        expect(
          readDiagnostics().some(
            (record) =>
              record.scope === "snapshot-lineage" && record.message.includes("quarantined"),
          ),
        ).toBe(true);
      });
    },
  );

  it("repairs empty and quarantines non-empty NULL lineage rows without legacy table", async () => {
    await withTempHome(async (home) => {
      const healthyContent = "healthy\n";
      const healthyHash = snapshotHashFor(healthyContent);
      const store = await loadHashStore();
      upsertSnapshot(store, {
        path: "/modern/healthy.ts",
        snapshotHash: healthyHash,
        lineCount: 1,
        hashes: ["AAAA"],
        content: healthyContent,
      });
      shutdownHashStore();

      const db = new DatabaseSync(legacyStorePath(home), { defensive: false } as never);
      let emptyId: number;
      let badId: number;
      try {
        db.exec("PRAGMA foreign_keys = ON");
        const insertNull = db.prepare(
          "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage) " +
            "VALUES (?, ?, ?, ?, 1, ?, NULL)",
        );
        emptyId = Number(
          insertNull.run("/modern/null-empty.ts", snapshotHashFor(""), 0, NOW, ANCHOR_GENERATION)
            .lastInsertRowid,
        );
        badId = Number(
          insertNull.run(
            "/modern/null-bad.ts",
            snapshotHashFor("bad\n"),
            1,
            NOW + 1,
            ANCHOR_GENERATION,
          ).lastInsertRowid,
        );
        const insertLease = db.prepare(
          "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
            "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        );
        insertLease.run(SESSION, "/modern/healthy.ts", "AAAA", 1, "0", healthyHash, 1, NOW);
        insertLease.run(
          SESSION,
          "/modern/null-empty.ts",
          "AAAA",
          1,
          "0",
          snapshotHashFor(""),
          1,
          NOW,
        );
        insertLease.run(
          SESSION,
          "/modern/null-bad.ts",
          "BBBB",
          2,
          "0",
          snapshotHashFor("bad\n"),
          1,
          NOW,
        );
      } finally {
        db.close();
      }

      const reopened = await loadHashStore();
      expect(getSnapshot(reopened, "/modern/healthy.ts", healthyContent)).toEqual(["AAAA"]);
      const repaired = reopened.db
        .prepare("SELECT lineage, length(lineage) AS n FROM file_snapshots WHERE snapshot_id = ?")
        .get(emptyId) as { lineage: Uint8Array | null; n: number | null };
      expect(repaired.lineage).not.toBeNull();
      expect(repaired.n).toBe(0);
      expect(
        (
          reopened.db
            .prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE snapshot_id = ?")
            .get(badId) as { n: number }
        ).n,
      ).toBe(0);
      expect(
        (
          reopened.db
            .prepare("SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ?")
            .get("/modern/null-bad.ts") as { n: number }
        ).n,
      ).toBe(0);
      expect(
        (
          reopened.db
            .prepare("SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ?")
            .get("/modern/null-empty.ts") as { n: number }
        ).n,
      ).toBe(1);
    });
  });
});
