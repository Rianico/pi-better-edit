/**
 * #365 — `file_undo` is keyed by `(session_id, path)`, and a composite primary key forces a table
 * rebuild rather than an `ALTER`. This pins the rebuild the ensure performs on every open: it runs
 * once, keeps every legacy `(NULL, path)` row (SQLite treats NULLs as distinct in a rowid table's
 * composite key, so no real session matches them), rebuilds the path index the old PK provided
 * implicitly, and is a no-op once the key is composite.
 */
// Ref: docs/adr/0021-undo-is-session-scoped-and-content-versioned.md

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { ensureFileUndoSchema } from "../../src/hash-store";
import { getUndoEntry, upsertUndo } from "../../src/undo-store";
import type { HashStore } from "../../src/hash-store";

const SESSION = "fixture-session";

const LEGACY_FILE_UNDO_DDL =
  "CREATE TABLE IF NOT EXISTS file_undo (" +
  "path TEXT PRIMARY KEY, " +
  "content TEXT NOT NULL, " +
  "bom TEXT NOT NULL, " +
  "ending TEXT NOT NULL, " +
  "effective_ending TEXT, " +
  "pre_image_mixed INTEGER, " +
  "hashes TEXT NOT NULL, " +
  "result_content TEXT NOT NULL, " +
  "snapshot_hash TEXT, " +
  "updated_at INTEGER NOT NULL" +
  ")";

function legacyStore(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(LEGACY_FILE_UNDO_DDL);
  db.exec("ALTER TABLE file_undo ADD COLUMN transaction_id TEXT");
  db.exec("ALTER TABLE file_undo ADD COLUMN raw_pre TEXT");
  db.exec("ALTER TABLE file_undo ADD COLUMN anchor_generation INTEGER NOT NULL DEFAULT 0");
  db.prepare(
    "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("/legacy.ts", "old", "", "\n", '["abcc"]', "new", 1);
  db.exec("CREATE INDEX IF NOT EXISTS idx_file_undo_transaction_id ON file_undo (transaction_id)");
  return db;
}

function primaryKey(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name, pk FROM pragma_table_info('file_undo') WHERE pk > 0 ORDER BY pk")
    .all() as { name: string; pk: number }[];
  return rows.map((row) => row.name);
}

function indexNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'file_undo'")
    .all() as { name: string }[];
  return rows.map((row) => row.name);
}

function undoRows(
  db: DatabaseSync,
): { path: string; session_id: string | null; content: string }[] {
  return db
    .prepare("SELECT path, session_id, content FROM file_undo ORDER BY path, session_id")
    .all() as { path: string; session_id: string | null; content: string }[];
}

function storeOf(db: DatabaseSync): HashStore {
  return { db, engine: "node:sqlite" };
}

describe("file_undo — composite (session_id, path) primary key (#365)", () => {
  it("rebuilds a legacy path-keyed table once, keeping its rows unowned", () => {
    const db = legacyStore();
    try {
      expect(primaryKey(db)).toEqual(["path"]);

      ensureFileUndoSchema(db);

      expect(primaryKey(db)).toEqual(["session_id", "path"]);
      expect(undoRows(db)).toEqual([{ path: "/legacy.ts", session_id: null, content: "old" }]);
      expect(indexNames(db)).toEqual(
        expect.arrayContaining(["idx_file_undo_transaction_id", "idx_file_undo_path"]),
      );

      ensureFileUndoSchema(db);

      expect(primaryKey(db)).toEqual(["session_id", "path"]);
      expect(undoRows(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("keeps every NULL-session row and replaces one (session, path) row on upsert", () => {
    const db = legacyStore();
    try {
      ensureFileUndoSchema(db);
      const legacyRow = (path: string): void => {
        db.prepare(
          "INSERT INTO file_undo " +
            "(path, session_id, content, bom, ending, effective_ending, pre_image_mixed, hashes, " +
            "result_content, snapshot_hash, transaction_id, raw_pre, anchor_generation, updated_at) " +
            "VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?)",
        ).run(path, "legacy", "", "\n", "\n", 0, '["abcc"]', "legacy result", 1);
      };
      legacyRow("/a.ts");
      legacyRow("/b.ts");
      expect(undoRows(db).filter((row) => row.session_id === null)).toHaveLength(3);

      const entry = {
        content: "first",
        bom: "",
        ending: "\n",
        hashes: ["abcc"],
        resultContent: "first!",
      };
      upsertUndo(storeOf(db), "/a.ts", entry, SESSION);
      upsertUndo(storeOf(db), "/a.ts", { ...entry, content: "second" }, SESSION);

      expect(getUndoEntry(storeOf(db), "/a.ts", SESSION)?.content).toBe("second");
      expect(undoRows(db).filter((row) => row.session_id === SESSION)).toHaveLength(1);
      expect(undoRows(db).filter((row) => row.session_id === null)).toHaveLength(3);
    } finally {
      db.close();
    }
  });
});
