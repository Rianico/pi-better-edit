/**
 * SAFETY: store-kernel/schema — the ONE DDL owner for `file_snapshots`, `lineage_chunks` and
 * `served_session_meta`: CREATE TABLEs, column additions/renames, and the packed/chunked
 * lineage migrations. Other modules call these ensures instead of restating DDL.
 * Dependency direction is acyclic: schema -> snapshot-lineage (codec) -> transaction (direct path; no barrel cycle).
 */
import type { DatabaseSync } from "node:sqlite";
import { isAnchorSpelling } from "../hashline/alphabet.js";
import { reportDiagnostic } from "../diagnostics.js";
import {
  encodeSnapshotLineageColumns,
  persistLineageChunks,
  SNAPSHOT_LINEAGE_CHUNKED_MODE,
  validateSnapshotLineageBlob,
} from "../snapshot-lineage.js";
import { beginTransaction, withTransaction } from "./transaction.js";

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return row?.name === table;
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  return readTableColumns(db, table as DdlTable).has(column);
}

interface MigratedLineageLine {
  lineId: number;
  canonHash: number;
  rawHash: number | null;
  anchor: string;
}

const MIGRATION_COLUMNS = {
  cut_intent: { direction: "TEXT" },
  file_snapshots: { stat_key: "TEXT", lineage_mode: "TEXT" },
  file_undo: {
    snapshot_hash: "TEXT",
    transaction_id: "TEXT",
    raw_pre: "TEXT",
    effective_ending: "TEXT",
    pre_image_mixed: "INTEGER",
    session_id: "TEXT",
  },
  served_session_meta: {
    outline_folds: "TEXT",
    hashes: "TEXT",
    blocked_hashes: "TEXT",
    epoch_id: "TEXT",
    mirror_mode: "TEXT",
    mirror_snapshot_id: "INTEGER",
    mirror_snapshot_hash: "TEXT",
  },
} as const;

/** Tables carrying a migrated column from the map above. */
export type MigrationTable = keyof typeof MIGRATION_COLUMNS;

/** Tables carrying the `anchor_generation` generation column. */
type GenerationTable = "file_snapshots" | "file_undo";

/** Every table the DDL helpers may name. */
export type DdlTable = MigrationTable | GenerationTable | "served_leases";

export function readTableColumns(db: DatabaseSync, table: DdlTable): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

export function tableColumns(db: DatabaseSync, table: DdlTable): Set<string> {
  try {
    return readTableColumns(db, table);
  } catch {
    return new Set<string>();
  }
}

export function addColumnIfMissing<T extends MigrationTable>(
  db: DatabaseSync,
  table: T,
  column: keyof (typeof MIGRATION_COLUMNS)[T] & string,
): void {
  const definitions: Readonly<Record<string, string>> = MIGRATION_COLUMNS[table];
  const definition = definitions[column];
  if (!tableColumns(db, table).has(column)) {
    // pi-lens-ignore: sql-injection -- the identifier comes from a closed MigrationTable/GenerationTable literal union; no external input
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function renameGenerationColumn(db: DatabaseSync, table: GenerationTable): void {
  const cols = tableColumns(db, table);
  if (cols.has("anchor_generation")) return;
  if (cols.has("canon_version")) {
    try {
      // pi-lens-ignore: sql-injection -- the identifier comes from a closed MigrationTable/GenerationTable literal union; no external input
      db.exec(`ALTER TABLE ${table} RENAME COLUMN canon_version TO anchor_generation`);
      return;
    } catch {
      // pi-lens-ignore: sql-injection -- the identifier comes from a closed MigrationTable/GenerationTable literal union; no external input
      db.exec(`ALTER TABLE ${table} ADD COLUMN anchor_generation INTEGER NOT NULL DEFAULT 0`);
      // pi-lens-ignore: sql-injection -- the identifier comes from a closed MigrationTable/GenerationTable literal union; no external input
      db.exec(`UPDATE ${table} SET anchor_generation = canon_version`);
      // Ref: docs/.archive_adrs/0031-file-scoped-anchors-residual-and-generation-discipline.md
      try {
        // pi-lens-ignore: sql-injection -- the identifier comes from a closed MigrationTable/GenerationTable literal union; no external input
        db.exec(`ALTER TABLE ${table} DROP COLUMN canon_version`);
      } catch (dropError: unknown) {
        reportDiagnostic("hash-store", "skipped DROP COLUMN canon_version:", dropError);
      }
      return;
    }
  }
  // pi-lens-ignore: sql-injection -- the identifier comes from a closed MigrationTable/GenerationTable literal union; no external input
  db.exec(`ALTER TABLE ${table} ADD COLUMN anchor_generation INTEGER NOT NULL DEFAULT 0`);
}

/** Create `lineage_chunks` if absent — the sole DDL statement for this table. */
function ensureLineageChunksTable(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS lineage_chunks (" +
      "chunk_hash BLOB PRIMARY KEY, " +
      "data BLOB NOT NULL" +
      ")",
  );
}

/** Create `file_snapshots` and its indexes if absent, then the packed-lineage migration. */
export function ensureFileSnapshotsTable(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS file_snapshots (" +
      "snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT, " +
      "path TEXT NOT NULL, " +
      "snapshot_hash TEXT NOT NULL, " +
      "line_count INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL, " +
      "committed INTEGER NOT NULL DEFAULT 1, " +
      "lineage BLOB, " +
      "UNIQUE (path, snapshot_hash)" +
      ")",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_created ON file_snapshots (created_at)");
  db.exec(
    "CREATE TABLE IF NOT EXISTS line_id_counters (" +
      "path TEXT PRIMARY KEY, " +
      "next_id INTEGER NOT NULL" +
      ")",
  );
  // Ref: https://github.com/Rianico/pi-better-edit/issues/420
  migrateLineageToPackedColumns(db);
  renameGenerationColumn(db, "file_snapshots");
  // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md
  addColumnIfMissing(db, "file_snapshots", "stat_key");
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456
  addColumnIfMissing(db, "file_snapshots", "lineage_mode");
  ensureLineageChunksTable(db);
  db.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_path_stat ON file_snapshots (path, stat_key)");
}

/** Create `served_session_meta` if absent and add every migrated column it may lack. */
export function ensureServedSessionMeta(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS served_session_meta (" +
      "session_id TEXT NOT NULL, " +
      "file_path TEXT NOT NULL, " +
      "reported TEXT, " +
      "outline_folds TEXT, " +
      "hashes TEXT, " +
      "blocked_hashes TEXT, " +
      "epoch_id TEXT, " +
      "mirror_mode TEXT, " +
      "mirror_snapshot_id INTEGER, " +
      "mirror_snapshot_hash TEXT, " +
      "updated_at INTEGER NOT NULL, " +
      "PRIMARY KEY (session_id, file_path)" +
      ")",
  );
  addColumnIfMissing(db, "served_session_meta", "outline_folds");
  addColumnIfMissing(db, "served_session_meta", "hashes");
  addColumnIfMissing(db, "served_session_meta", "blocked_hashes");
  addColumnIfMissing(db, "served_session_meta", "epoch_id");
  addColumnIfMissing(db, "served_session_meta", "mirror_mode");
  addColumnIfMissing(db, "served_session_meta", "mirror_snapshot_id");
  addColumnIfMissing(db, "served_session_meta", "mirror_snapshot_hash");
}

function parseLegacyDigest(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffffffff) return null;
  return parsed >>> 0;
}

function parseLegacyLineId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    return null;
  }
  return value >>> 0;
}

interface LegacyLineageRow {
  snapshot_id: number;
  line_number: number;
  line_id: unknown;
  canon_hash: unknown;
  raw_hash: unknown;
  anchor: unknown;
}

interface SnapshotTarget {
  snapshotId: number;
  path: string;
  snapshotHash: string;
  reason: string;
}

interface PendingSnapshot {
  path: string;
  snapshotHash: string;
  lineCount: number;
}

interface PackedRepairRow {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
}

function quarantineSnapshots(db: DatabaseSync, targets: readonly SnapshotTarget[]): void {
  if (targets.length === 0) return;
  const deleteSnapshot = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");
  const deleteLeases = tableExists(db, "served_leases")
    ? db.prepare("DELETE FROM served_leases WHERE file_path = ? AND served_snapshot_hash = ?")
    : undefined;
  for (const target of targets) {
    reportDiagnostic(
      "snapshot-lineage",
      `[snapshot-lineage] quarantined snapshot ${target.snapshotId} (${target.path}): ${target.reason}`,
    );
    deleteSnapshot.run(target.snapshotId);
    deleteLeases?.run(target.path, target.snapshotHash);
  }
}

function selectPackedRepairRows(db: DatabaseSync): PackedRepairRow[] {
  const rows = db
    .prepare(
      "SELECT snapshot_id, path, snapshot_hash, line_count " +
        "FROM file_snapshots WHERE lineage IS NULL",
    )
    .all();
  // SAFETY: the SELECT names exactly these columns; node:sqlite rows are untyped.
  return rows as unknown as PackedRepairRow[];
}

function applyPackedRepair(db: DatabaseSync, rows: readonly PackedRepairRow[]): void {
  if (rows.length === 0) return;
  const updateEmpty = db.prepare(
    "UPDATE file_snapshots SET lineage = zeroblob(0) WHERE snapshot_id = ?",
  );
  const quarantined: SnapshotTarget[] = [];
  for (const row of rows) {
    if (row.line_count === 0) {
      updateEmpty.run(row.snapshot_id);
      continue;
    }
    quarantined.push({
      snapshotId: row.snapshot_id,
      path: row.path,
      snapshotHash: row.snapshot_hash,
      reason: `NULL lineage for a ${row.line_count}-line snapshot`,
    });
  }
  quarantineSnapshots(db, quarantined);
}

function repairPackedLineageRows(db: DatabaseSync): void {
  const rows = selectPackedRepairRows(db);
  if (rows.length === 0) return;
  withTransaction(db, () => applyPackedRepair(db, rows), {
    scope: "snapshot-lineage",
    rollbackMessage: "[snapshot-lineage] failed to rollback lineage repair:",
  });
}

/**
 * Transactional, idempotent migration from the row-oriented `line_lineage` table to one packed
 * `file_snapshots.lineage` blob per committed snapshot. A failure rolls back both the column and
 * the legacy table, leaving the old store usable. Malformed legacy rows quarantine only their own
 * snapshot (and its dependent `served_leases`); healthy snapshots keep migrating.
 */
function migrateLineageToPackedColumns(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  const legacyExists = tableExists(db, "line_lineage");
  const lineageColumnExists = columnExists(db, "file_snapshots", "lineage");
  if (!legacyExists && lineageColumnExists) {
    repairPackedLineageRows(db);
    return;
  }

  const tx = beginTransaction(db, {
    scope: "snapshot-lineage",
    rollbackMessage: "[snapshot-lineage] failed to rollback lineage migration:",
  });
  try {
    if (!lineageColumnExists) {
      // pi-lens-ignore: sql-injection -- fixed identifier; no external input
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage BLOB");
    }
    if (!legacyExists) {
      applyPackedRepair(db, selectPackedRepairRows(db));
      tx.commit();
      return;
    }
    const rawPendingRows = db
      .prepare(
        "SELECT snapshot_id, path, snapshot_hash, line_count FROM file_snapshots WHERE lineage IS NULL",
      )
      .all();
    // SAFETY: the SELECT names exactly these columns; node:sqlite rows are untyped.
    const pendingRows = rawPendingRows as unknown as {
      snapshot_id: number;
      path: string;
      snapshot_hash: string;
      line_count: number;
    }[];
    const pending = new Map<number, PendingSnapshot>(
      pendingRows.map((row) => [
        row.snapshot_id,
        { path: row.path, snapshotHash: row.snapshot_hash, lineCount: row.line_count },
      ]),
    );
    const quarantined: SnapshotTarget[] = [];
    if (pending.size > 0) {
      const update = db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?");
      const updateEmpty = db.prepare(
        "UPDATE file_snapshots SET lineage = zeroblob(0) WHERE snapshot_id = ?",
      );
      const legacyColumnExists = columnExists(db, "line_lineage", "raw_hash");
      const selectRows = legacyColumnExists
        ? db.prepare(
            "SELECT snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor " +
              "FROM line_lineage ORDER BY snapshot_id ASC, line_number ASC",
          )
        : db.prepare(
            "SELECT snapshot_id, line_number, line_id, canon_hash, NULL AS raw_hash, anchor " +
              "FROM line_lineage ORDER BY snapshot_id ASC, line_number ASC",
          );
      let currentSnapshotId: number | undefined;
      let lines: MigratedLineageLine[] = [];
      let corruptReason: string | undefined;
      let expectedLineNumber = 1;

      const finalize = (snapshotId: number): void => {
        const meta = pending.get(snapshotId);
        pending.delete(snapshotId);
        if (meta === undefined) return;
        let reason = corruptReason;
        if (reason === undefined && lines.length !== meta.lineCount) {
          reason = `legacy lineage count ${lines.length} does not match line_count ${meta.lineCount}`;
        }
        if (reason !== undefined) {
          quarantined.push({
            snapshotId,
            path: meta.path,
            snapshotHash: meta.snapshotHash,
            reason,
          });
        } else {
          update.run(
            encodeSnapshotLineageColumns(
              lines.map((line) => line.anchor),
              lines.map((line) => line.lineId),
              lines.map((line) => line.canonHash),
              lines.map((line) => line.rawHash),
            ),
            snapshotId,
          );
        }
        lines = [];
        corruptReason = undefined;
      };

      for (const raw of selectRows.iterate() as Iterable<LegacyLineageRow>) {
        if (raw.snapshot_id !== currentSnapshotId) {
          if (currentSnapshotId !== undefined) finalize(currentSnapshotId);
          currentSnapshotId = raw.snapshot_id;
          lines = [];
          corruptReason = undefined;
          expectedLineNumber = 1;
        }
        const meta = pending.get(currentSnapshotId);
        if (meta === undefined) continue;
        if (corruptReason !== undefined) continue;
        if (raw.line_number !== expectedLineNumber) {
          corruptReason = `legacy row line_number ${String(raw.line_number)} is not contiguous at expected ${expectedLineNumber}`;
          continue;
        }
        expectedLineNumber++;
        const lineId = parseLegacyLineId(raw.line_id);
        if (lineId === null) {
          corruptReason = `invalid legacy line_id ${String(raw.line_id)} at line ${raw.line_number}`;
          continue;
        }
        const canonHash = parseLegacyDigest(raw.canon_hash);
        if (canonHash === null) {
          corruptReason = `invalid legacy canon_hash ${String(raw.canon_hash)} at line ${raw.line_number}`;
          continue;
        }
        const rawHash = raw.raw_hash === null ? null : parseLegacyDigest(raw.raw_hash);
        if (raw.raw_hash !== null && rawHash === null) {
          corruptReason = `invalid legacy raw_hash ${String(raw.raw_hash)} at line ${raw.line_number}`;
          continue;
        }
        if (!isAnchorSpelling(raw.anchor)) {
          corruptReason = `invalid legacy anchor ${String(raw.anchor)} at line ${raw.line_number}`;
          continue;
        }
        lines.push({ lineId, canonHash, rawHash, anchor: raw.anchor });
      }
      if (currentSnapshotId !== undefined) finalize(currentSnapshotId);
      for (const [snapshotId, meta] of pending) {
        if (meta.lineCount === 0) {
          updateEmpty.run(snapshotId);
        } else {
          quarantined.push({
            snapshotId,
            path: meta.path,
            snapshotHash: meta.snapshotHash,
            reason: `no legacy lineage rows for a ${meta.lineCount}-line snapshot`,
          });
        }
      }
    }
    quarantineSnapshots(db, quarantined);
    db.exec("DROP TABLE line_lineage");
    tx.commit();
  } catch (error) {
    tx.rollback();
    throw error;
  }
}

/**
 * Transactional, idempotent migration from legacy packed lineage rows to chunked
 * manifests (#456), run on the stamp-due slow path only (a reopened v18 store does
 * zero writes). Each packed row is validated, cut into 1024-line chunks, deduped into
 * `lineage_chunks`, and swapped for its manifest under an optimistic
 * `lineage_mode IS NULL` guard — all in one transaction, so a failure leaves every
 * packed row readable exactly as before. Rows whose packed bytes do not validate are
 * left packed (their reads already fail closed and heal by content hash).
 */
export function migrateLineageToChunked(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  if (!columnExists(db, "file_snapshots", "lineage")) return;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456
  if (columnExists(db, "file_snapshots", "lineage_mode") && tableExists(db, "lineage_chunks")) {
    const pending = db
      .prepare(
        "SELECT 1 FROM file_snapshots WHERE lineage IS NOT NULL AND lineage_mode IS NULL LIMIT 1",
      )
      .get();
    if (pending === undefined) return;
  }
  const tx = beginTransaction(db, {
    scope: "snapshot-lineage",
    rollbackMessage: "[snapshot-lineage] failed to rollback chunked lineage migration:",
  });
  try {
    ensureLineageChunksTable(db);
    if (!columnExists(db, "file_snapshots", "lineage_mode")) {
      // pi-lens-ignore: sql-injection -- fixed identifier; no external input
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage_mode TEXT");
    }
    const rows = db
      .prepare(
        "SELECT snapshot_id, lineage, line_count FROM file_snapshots " +
          "WHERE lineage IS NOT NULL AND lineage_mode IS NULL",
      )
      .all() as { snapshot_id: number; lineage: Uint8Array | null; line_count: number }[];
    const update = db.prepare(
      "UPDATE file_snapshots SET lineage = ?, lineage_mode = ? " +
        "WHERE snapshot_id = ? AND lineage_mode IS NULL",
    );
    for (const row of rows) {
      const packed = validateSnapshotLineageBlob(row.lineage, row.line_count);
      if (packed === null) continue;
      const manifest = persistLineageChunks(db, packed, undefined, {
        anchorsValidated: true,
      });
      update.run(manifest, SNAPSHOT_LINEAGE_CHUNKED_MODE, row.snapshot_id);
    }
    tx.commit();
  } catch (error) {
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — owned rollback fires the chunk-cache hook (registered at first cache materialization) inside the seam.
    tx.rollback();
    throw error;
  }
}
