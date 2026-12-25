import type { DatabaseSync } from "node:sqlite";
import { RESOLVABLE_LEASE_SQL, SNAPSHOT_COMMITTED_BYTES_TABLE } from "../hash-store.js";
import { SNAPSHOT_LINEAGE_BYTES_PER_LINE } from "../snapshot-lineage.js";
import { getCached, withBusyRetry } from "../store-kernel/index.js";
import { SERVED_TTL_MS } from "../constants.js";
import { reportDiagnostic } from "../diagnostics.js";

/**
 * The CAS store is a bounded cache: 50 MB globally, and
 * `min(10, max(2, floor(10 MB / snapshot_lineage_bytes)))` versions per path, where
 * `snapshot_lineage_bytes` is the actual packed BLOB byte length (a NULL or zero-byte lineage falls back
 * to the one-line minimum only as the retention denominator). Eviction is global, oldest-`created_at` first.
 * Identity wins over budget: a snapshot a live anchor can still resolve through — an active lease,
 * an undo restore target, or a lease retired inside the 1-hour grace — is PINNED. An all-pinned
 * candidate set defers instead: a soft overflow that lapses with the 7-day TTL, which
 * `overSoftOverflow` reports and the 100 MB ceiling alone governs.
 */

export const VACUUM_GLOBAL_BUDGET_BYTES = 50 * 1024 * 1024;
export const VACUUM_SOFT_OVERFLOW_BYTES = 100 * 1024 * 1024;
export const VACUUM_PER_PATH_BUDGET_BYTES = 10 * 1024 * 1024;
export const VACUUM_MAX_SNAPSHOTS_PER_PATH = 10;
export const VACUUM_MIN_SNAPSHOTS_PER_PATH = 2;
export const VACUUM_LINEAGE_BYTES_PER_LINE = SNAPSHOT_LINEAGE_BYTES_PER_LINE;
export const VACUUM_RETIRED_PIN_MS = 60 * 60 * 1000;

/** Bounds for one vacuum pass; the policy values are the module-level production constants. */
export interface VacuumOptions {
  /**
   * Snapshot ids that must survive this pass regardless of budget or per-path retention: the
   * version an in-flight materialization is about to serve. The sweep runs before `served_leases`
   * exists for that version, so without this the freshly materialized row is the unpinned
   * candidate oldest-first eviction takes (spec §3.6.1 — retention must never delete the row the
   * caller is serving, or the next edit is permanently uneditable).
   */
  protectSnapshotIds?: Iterable<number>;
}

export interface VacuumResult {
  /** Snapshots deleted by this pass. */
  evicted: number;
  /** Lineage bytes retained after the pass. */
  totalBytes: number;
  /**
   * Lineage bytes retained by pinned snapshots when the pin probe runs; zero on probe-deferred
   * under-budget full sweeps and fast-path passes where no eviction is possible.
   */
  pinnedBytes: number;
  /** Overflow past the hard budget that the pinned set forces the store to keep. */
  deferredBytes: number;
  /** Whether that deferred overflow exceeds the tolerated soft cap (spec §3.6.1). */
  overSoftOverflow: boolean;
}

interface VacuumSnapshotRow {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
  lineage_bytes: number | null;
  created_at: number;
}

interface VacuumStmts {
  listSnapshots: () => VacuumSnapshotRow[];
  listPinned: (
    activeCutoff: number,
    graceCutoff: number,
    denseCutoff: number,
  ) => {
    snapshot_id: number;
  }[];
  deleteSnapshot: (snapshotId: number) => void;
  readCommittedBytes: () => number | undefined;
  snapshotPath: (snapshotId: number) => { path: string } | undefined;
  pathSnapshotCount: (path: string) => { n: number } | undefined;
  pathNewestLineageBytes: (path: string) => { bytes: number } | undefined;
  reconcileCommittedBytes: (totalBytes: number) => void;
}

const vacuumStmtsCache = new WeakMap<DatabaseSync, VacuumStmts>();

function vacuumStmts(db: DatabaseSync): VacuumStmts {
  return getCached(db, vacuumStmtsCache, buildVacuumStmts);
}

function buildVacuumStmts(db: DatabaseSync): VacuumStmts {
  const listStmt = db.prepare(
    "SELECT snapshot_id, path, snapshot_hash, line_count, length(lineage) AS lineage_bytes, created_at " +
      "FROM file_snapshots WHERE committed = 1 ORDER BY created_at ASC, snapshot_id ASC",
  );
  const pinnedStmt = db.prepare(
    "SELECT DISTINCT fs.snapshot_id AS snapshot_id FROM file_snapshots fs " +
      "WHERE fs.committed = 1 AND (" +
      // Ref: docs/.archive_adrs/0045-ttl-ends-lease-resolution.md
      "EXISTS (SELECT 1 FROM served_leases WHERE served_leases.file_path = fs.path " +
      "AND served_leases.served_snapshot_hash = fs.snapshot_hash " +
      `AND ((${RESOLVABLE_LEASE_SQL}) OR served_leases.retired_at >= ?)) ` +
      "OR EXISTS (SELECT 1 FROM file_undo fu WHERE fu.path = fs.path " +
      "AND fu.snapshot_hash = fs.snapshot_hash) " +
      "OR EXISTS (SELECT 1 FROM served_session_meta sm WHERE sm.mirror_mode = 'dense' " +
      "AND sm.mirror_snapshot_id = fs.snapshot_id AND sm.mirror_snapshot_hash = fs.snapshot_hash " +
      "AND sm.file_path = fs.path AND sm.updated_at >= ?))",
  );
  const deleteSnapshotStmt = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");
  const snapshotPathStmt = db.prepare(
    "SELECT path FROM file_snapshots WHERE snapshot_id = ? AND committed = 1",
  );
  const pathSnapshotCountStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ? AND committed = 1",
  );
  const pathNewestLineageBytesStmt = db.prepare(
    "SELECT COALESCE(length(lineage), 0) AS bytes FROM file_snapshots " +
      "WHERE path = ? AND committed = 1 ORDER BY created_at DESC, snapshot_id DESC LIMIT 1",
  );
  const committedBytesStmt: ReturnType<DatabaseSync["prepare"]>[] = [];
  let setCommittedBytesStmt: ReturnType<DatabaseSync["prepare"]> | undefined;
  const readCommittedBytesRow = (): { bytes?: unknown } | undefined => {
    if (committedBytesStmt.length === 0) {
      try {
        // pi-lens-ignore: sql-injection -- the table name is a module-level literal constant; no external input
        const statement = db.prepare(
          `SELECT bytes FROM ${SNAPSHOT_COMMITTED_BYTES_TABLE} WHERE id = 1`,
        );
        committedBytesStmt.push(statement);
      } catch {
        return undefined;
      }
    }
    return committedBytesStmt[0]!.get() as { bytes?: unknown } | undefined;
  };
  return {
    // SAFETY: node:sqlite returns the exact column list selected by `listStmt`; this cast names that projection.
    listSnapshots: () => listStmt.all() as unknown as VacuumSnapshotRow[],
    // SAFETY: `pinnedStmt` selects only `snapshot_id`; this cast names that projection.
    listPinned: (...params) => pinnedStmt.all(...params) as unknown as { snapshot_id: number }[],
    deleteSnapshot: (snapshotId) => deleteSnapshotStmt.run(snapshotId),
    readCommittedBytes: () => {
      const row = readCommittedBytesRow();
      if (row === undefined) return undefined;
      const bytes = row.bytes;
      return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0
        ? bytes
        : undefined;
    },
    reconcileCommittedBytes: (totalBytes) => {
      const row = readCommittedBytesRow();
      if (row === undefined) return;
      if (typeof row.bytes === "number" && row.bytes === totalBytes) return;
      let stmt = setCommittedBytesStmt;
      if (stmt === undefined) {
        try {
          // pi-lens-ignore: sql-injection -- the table name is a module-level literal constant; no external input
          const statement = db.prepare(
            `UPDATE ${SNAPSHOT_COMMITTED_BYTES_TABLE} SET bytes = COALESCE(` +
              "(SELECT SUM(CASE WHEN committed = 1 THEN COALESCE(length(lineage), 0) ELSE 0 END) " +
              "FROM file_snapshots), 0) WHERE id = 1",
          );
          stmt = statement;
          setCommittedBytesStmt = statement;
        } catch (error) {
          reportDiagnostic(
            "snapshot-store",
            "[snapshot-store] snapshot byte counter reconcile skipped:",
            error,
          );
          return;
        }
      }
      const writeStmt = stmt;
      try {
        withBusyRetry(() => writeStmt.run());
      } catch (error) {
        reportDiagnostic(
          "snapshot-store",
          "[snapshot-store] snapshot byte counter reconcile failed:",
          error,
        );
      }
    },
    // SAFETY: `snapshotPathStmt` selects only `path`; this cast names that projection.
    snapshotPath: (...params) =>
      snapshotPathStmt.get(...params) as unknown as { path: string } | undefined,
    // SAFETY: `pathSnapshotCountStmt` selects only `n`; this cast names that projection.
    pathSnapshotCount: (...params) =>
      pathSnapshotCountStmt.get(...params) as unknown as { n: number } | undefined,
    // SAFETY: `pathNewestLineageBytesStmt` selects only `bytes`; this cast names that projection.
    pathNewestLineageBytes: (...params) =>
      pathNewestLineageBytesStmt.get(...params) as unknown as { bytes: number } | undefined,
  };
}

function lineageBytes(row: VacuumSnapshotRow): number {
  const actual = Number(row.lineage_bytes ?? 0);
  const declared = Number(row.line_count);
  if (Number.isFinite(actual) && actual > 0 && Number.isFinite(declared) && declared >= 0) {
    const expected = declared * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    if (Number.isSafeInteger(expected) && expected !== actual) {
      reportDiagnostic(
        "snapshot-store",
        `[snapshot-store] snapshot ${row.snapshot_id} lineage bytes ${actual} differ from line_count ${declared} * ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}; pricing actual bytes`,
      );
    }
  }
  return Number.isFinite(actual) && actual > 0 ? actual : 0;
}

function perPathRetention(
  newestLineageBytes: number,
  windowBudget: number,
  perLine: number,
  maxVersions: number,
  minVersions: number,
): number {
  const snapshotLineageBytes = Math.max(perLine, newestLineageBytes);
  const window = Math.floor(windowBudget / snapshotLineageBytes);
  return Math.min(maxVersions, Math.max(minVersions, window));
}

/**
 * Under-budget post-insert check (#396, Option A): read the trigger-maintained committed-byte
 * total and probe retention for ONLY the paths the materialized snapshot ids name. Any over-budget
 * read or over-retention path falls through to the full sweep (and its deferred pin probe); an
 * all-under-budget result never lists committed snapshots or probes `listPinned`.
 */
function fastVacuumResult(
  stmts: VacuumStmts,
  protectIds: readonly number[],
): VacuumResult | undefined {
  const totalBytes = stmts.readCommittedBytes();
  if (totalBytes === undefined || totalBytes > VACUUM_GLOBAL_BUDGET_BYTES) return undefined;
  const touchedPaths = new Set<string>();
  for (const snapshotId of protectIds) {
    const row = stmts.snapshotPath(snapshotId);
    if (row !== undefined) touchedPaths.add(row.path);
  }
  if (touchedPaths.size === 0) return undefined;
  for (const path of touchedPaths) {
    const count = Number(stmts.pathSnapshotCount(path)?.n ?? 0);
    if (count <= VACUUM_MIN_SNAPSHOTS_PER_PATH) continue;
    const newestLineageBytes = Number(stmts.pathNewestLineageBytes(path)?.bytes ?? 0);
    const retention = perPathRetention(
      newestLineageBytes,
      VACUUM_PER_PATH_BUDGET_BYTES,
      VACUUM_LINEAGE_BYTES_PER_LINE,
      VACUUM_MAX_SNAPSHOTS_PER_PATH,
      VACUUM_MIN_SNAPSHOTS_PER_PATH,
    );
    if (count > retention) return undefined;
  }
  return {
    evicted: 0,
    totalBytes,
    pinnedBytes: 0,
    deferredBytes: 0,
    overSoftOverflow: false,
  };
}
/**
 * Enforce store retention across all paths (spec §3.6.1). The pass is a single oldest-first sweep
 * of every committed snapshot: a snapshot is deleted when the running total is over the global
 * budget, or when its path already retains more than its retention window. Pinned snapshots are
 * skipped unconditionally — they are the versions a live anchor can still resolve through.
 * Post-insert calls carrying protected snapshot ids first take the O(1) committed-byte counter check
 * (#396): under the global budget and within retention on only those ids' paths, the store skips
 * the full snapshot listing and the pin probe. A full sweep still runs on over-budget or
 * over-retention stores and defers its pin probe until an eviction is actually possible.
 */
export function vacuumSnapshots(db: DatabaseSync, options: VacuumOptions = {}): VacuumResult {
  const stmts = vacuumStmts(db);
  const protectIds =
    options.protectSnapshotIds === undefined ? [] : [...options.protectSnapshotIds];
  if (protectIds.length > 0) {
    const fast = fastVacuumResult(stmts, protectIds);
    if (fast !== undefined) return fast;
  }
  const now = Date.now();
  const rows = stmts.listSnapshots();
  const empty: VacuumResult = {
    evicted: 0,
    totalBytes: 0,
    pinnedBytes: 0,
    deferredBytes: 0,
    overSoftOverflow: false,
  };
  if (rows.length === 0) {
    stmts.reconcileCommittedBytes(0);
    return empty;
  }

  const newestLineageBytes = new Map<string, number>();
  const pathCounts = new Map<string, number>();
  const bytesBySnapshot = new Map<number, number>();
  let total = 0;
  for (const row of rows) {
    const cost = lineageBytes(row);
    bytesBySnapshot.set(row.snapshot_id, cost);
    newestLineageBytes.set(row.path, cost);
    pathCounts.set(row.path, (pathCounts.get(row.path) ?? 0) + 1);
    total += cost;
  }
  stmts.reconcileCommittedBytes(total);

  // Ref: https://github.com/Rianico/pi-better-edit/issues/396 -- defer the pin probe until eviction is possible: an under-budget store whose paths are all within retention cannot evict regardless of pin state.
  let evictionNeeded = total > VACUUM_GLOBAL_BUDGET_BYTES;
  if (!evictionNeeded) {
    for (const [path, count] of pathCounts) {
      const retention = perPathRetention(
        newestLineageBytes.get(path) ?? 0,
        VACUUM_PER_PATH_BUDGET_BYTES,
        VACUUM_LINEAGE_BYTES_PER_LINE,
        VACUUM_MAX_SNAPSHOTS_PER_PATH,
        VACUUM_MIN_SNAPSHOTS_PER_PATH,
      );
      if (count > retention) {
        evictionNeeded = true;
        break;
      }
    }
  }
  if (!evictionNeeded) {
    return {
      evicted: 0,
      totalBytes: total,
      pinnedBytes: 0,
      deferredBytes: 0,
      overSoftOverflow: false,
    };
  }

  const pinned = new Set(
    stmts
      .listPinned(now - SERVED_TTL_MS, now - VACUUM_RETIRED_PIN_MS, now - SERVED_TTL_MS)
      .map((row) => row.snapshot_id),
  );
  for (const id of protectIds) pinned.add(id);
  const evict: number[] = [];
  let pinnedBytes = 0;
  for (const row of rows) {
    const cost = bytesBySnapshot.get(row.snapshot_id) ?? lineageBytes(row);
    if (pinned.has(row.snapshot_id)) {
      pinnedBytes += cost;
      continue;
    }
    const retention = perPathRetention(
      newestLineageBytes.get(row.path) ?? cost,
      VACUUM_PER_PATH_BUDGET_BYTES,
      VACUUM_LINEAGE_BYTES_PER_LINE,
      VACUUM_MAX_SNAPSHOTS_PER_PATH,
      VACUUM_MIN_SNAPSHOTS_PER_PATH,
    );
    const retained = pathCounts.get(row.path) ?? 0;
    if (total > VACUUM_GLOBAL_BUDGET_BYTES || retained > retention) {
      evict.push(row.snapshot_id);
      total -= cost;
      pathCounts.set(row.path, retained - 1);
    }
  }

  if (evict.length > 0) deleteVacuumSnapshots(db, evict);
  const deferredBytes = Math.max(0, total - VACUUM_GLOBAL_BUDGET_BYTES);
  return {
    evicted: evict.length,
    totalBytes: total,
    pinnedBytes,
    deferredBytes,
    overSoftOverflow: deferredBytes > VACUUM_SOFT_OVERFLOW_BYTES - VACUUM_GLOBAL_BUDGET_BYTES,
  };
}

/**
 * Delete the evicted snapshots and their lineage in one transaction. The pass owns its transaction
 * only when the caller is outside one: `vacuumSnapshots` is invoked both after an authoritative
 * materialization commits and from the store-open hook.
 */
function deleteVacuumSnapshots(db: DatabaseSync, snapshotIds: number[]): void {
  const stmts = vacuumStmts(db);
  withBusyRetry(() => {
    // SAFETY: node:sqlite exposes `isTransaction` at runtime although DatabaseSync's public type omits it.
    const inTransaction = (db as unknown as { isTransaction?: boolean }).isTransaction === true;
    if (inTransaction) {
      for (const id of snapshotIds) stmts.deleteSnapshot(id);
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of snapshotIds) stmts.deleteSnapshot(id);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        reportDiagnostic(
          "snapshot-store",
          "[snapshot-store] failed to rollback vacuum transaction:",
          rollbackError,
        );
      }
      throw error;
    }
  });
}
