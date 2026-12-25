/**
 * SAFETY: ServedSession handle — deep implementation hiding HashStore, sessionKey, and healing.
 *
 * Keeps fact authority (what this session saw) inside the module. Callers get a
 * handle bound to (sessionKey, path); all storage details (sessionKey threading,
 * withStore batching, patchServed orphan healing (mirror-slot repair, unrelated to the retired heal-the-twin behavior), truncation, reported-set, TTL)
 * stay private — not part of the handle's interface. Adapter seam: HashStore
 * is injected (SQLite in prod, MemoryStore in tests) — local-substitutable.
 */

import { DatabaseSync } from "node:sqlite";
import { HASH_RE, isAnchorSpelling } from "../hashline/alphabet.js";
import { ANCHOR_GENERATION } from "../hashline/hash-identity.js";
import {
  SERVED_TTL_MS,
  SERVED_PRUNE_INTERVAL_MS,
  SERVED_LEASE_REFRESH_INTERVAL_MS,
  DENSE_MIRROR_REFRESH_MS,
} from "../constants.js";
import { loadHashStore, onStoreOpen, type HashStore } from "../hash-store.js";
import { withStore, withBusyRetry, getCached, markRun, due } from "../store-kernel/index.js";
import { vacuumSnapshots } from "../snapshot-store";
import type { ServedRow } from "./serve-render.js";
import type { OutlineFoldRange } from "../hashline/resolve.js";
import type { ServeRecordPolicy, ServedEntry } from "./types.js";
import { clearPath, clearSession, retireAnchorLine } from "./anchor-line-map.js";
import { reportDiagnostic } from "../diagnostics.js";
import {
  decodeSnapshotLineageLinesIn,
  decodeSnapshotLineageValidated,
  prepareSnapshotLineage,
  snapshotLineageLineIdsPresentIn,
  snapshotLineageRangeLineIdsPresent,
  validatedSnapshotLineageMatches,
  snapshotLineageAnchorsMatch,
  type ValidatedSnapshotLineage,
  snapshotLineageDedupedMirrorEquals,
  snapshotLineageDisplacedAnchors,
  visitValidatedSnapshotLineage,
  resolveSnapshotLineageBytes,
  resolveSnapshotLineageRangeBytes,
  decodeSnapshotLineageLines,
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
} from "../snapshot-lineage.js";
import {
  decodeMirrorPayload,
  dedupServedAnchors,
  encodeSpansPayload,
  type ServedMirrorMode,
} from "./mirror-codec.js";

export function sessionKeyFor(ctx?: { sessionManager?: { getSessionId(): string } }): string {
  const fromSession = ctx?.sessionManager?.getSessionId();
  if (fromSession) return fromSession;
  throw new Error(
    "sessionKeyFor: tool context carries no session — entrypoints must supply pi's ctx.sessionManager",
  );
}

/** A validated packed-lineage span already resolved by the caller (stat adoption), keyed by its 0-based start index — the grant decodes from it instead of re-resolving the same chunks. */
export interface ResolvedLineageRange {
  startIndex: number;
  bytes: Uint8Array;
}

interface ServedStmts {
  metaGetHashes: (
    sessionKey: string,
    path: string,
  ) =>
    | {
        hashes: string | null;
        mirror_mode: string | null;
        mirror_snapshot_id: number | null;
        mirror_snapshot_hash: string | null;
        updated_at: number;
      }
    | undefined;
  metaUpsertMirror: (
    sessionKey: string,
    path: string,
    mode: ServedMirrorMode | null,
    snapshotId: number | null,
    snapshotHash: string | null,
    payload: string | null,
    updatedAt: number,
  ) => void;
  metaGetBlocked: (
    sessionKey: string,
    path: string,
  ) => { blocked_hashes: string | null } | undefined;
  metaUpsertBlocked: (sessionKey: string, path: string, blocked: string, updatedAt: number) => void;
  metaClearBlocked: (sessionKey: string, path: string) => void;
  metaGetEpoch: (sessionKey: string, path: string) => { epoch_id: string | null } | undefined;
  metaUpsertEpoch: (sessionKey: string, path: string, epochId: string, updatedAt: number) => void;
  metaPruneHashesOlderThan: (updatedBefore: number) => void;
  /**
   * Whether the TTL prune has anything to clear — the SAME predicate and the SAME cutoff as
   * `metaPruneHashesOlderThan`, asked as a read so a due-but-empty run takes no write lock (#87c).
   */
  metaExpiredHashesExist: (updatedBefore: number) => boolean;
  snapshotByHash: (path: string, snapshotHash: string) => LeaseSnapshot | undefined;
  lineageAnchorsOf: (snapshotId: number) => LeaseLineageRow[];
  snapshotAnchorsMatch: (snapshotId: number, anchors: readonly string[]) => boolean;
  snapshotDedupedMirrorMatch: (snapshotId: number, values: readonly (string | null)[]) => boolean;
  /** Displaced anchors of a snapshot's VALIDATED lineage, or `null` when missing/invalid — never raw bytes. */
  snapshotDisplacedAnchors: (snapshotId: number, keep: ReadonlySet<string>) => string[] | null;
  /** Whether a snapshot's packed lineage validates (shape + anchor codes), without copying it. */
  snapshotLineageValid: (snapshotId: number) => boolean;
  /**
   * Re-stamp an unchanged mirror's `updated_at` only when it is older than `refreshBefore`
   * (the TTL-refresh companion of `SERVED_LEASE_REFRESH_INTERVAL_MS`): the `updated_at < ?` guard
   * keeps a fresh mirror a genuine zero-write read.
   */
  metaRefreshMirrorUpdatedAt: (
    sessionKey: string,
    path: string,
    updatedAt: number,
    refreshBefore: number,
  ) => void;
  /** Anchor strings of a snapshot's validated lineage, or `undefined` when missing/invalid. */
  snapshotAnchorStrings: (snapshotId: number) => string[] | undefined;
  /** Streams a snapshot lineage's records; `canonHash` rides as a number (stringify only on grant). */
  streamLineageAnchors: (
    snapshotId: number,
    visit: (anchor: string, lineId: number, canonHash: number) => void,
  ) => void;
  /**
   * The lineage rows for exactly these line numbers (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md): decodes only the
   * requested line numbers from the snapshot's single packed lineage BLOB (the BLOB is selected whole;
   * only the requested records are decoded in JS). A whole-file serve keeps `lineageAnchorsOf`, where
   * one full decode beats repeated range decodes.
   */
  lineageForLines: (
    snapshotId: number,
    lineNumbers: readonly number[],
    resolvedRanges?: readonly ResolvedLineageRange[],
  ) => LeaseLineageRow[];
  leaseUpsertMany: (
    sessionKey: string,
    path: string,
    snapshotHash: string,
    updatedAt: number,
    grants: LeaseGrant[],
  ) => boolean;
  /**
   * Sparse-grant companion (#395): re-stamp every still-active lease on the path with the snapshot
   * hash the commit wrote, in ONE UPDATE, so `isUniformLeaseFastPath` keeps selecting served
   * coordinates for the rows the grant did not touch.
   */
  leaseRefreshSnapshotHash: (
    sessionKey: string,
    path: string,
    snapshotHash: string,
    updatedAt: number,
  ) => void;
  leaseGet: (sessionKey: string, path: string, anchor: string) => ServedLease | undefined;
  leaseList: (sessionKey: string, path: string) => ServedLease[];
  /** `(anchor, canon_hash)` for every lease on the path — the canon-evidence lookup (#151). */
  leaseCanonHashes: (
    sessionKey: string,
    path: string,
  ) => Array<{ anchor: string; canon_hash: string }>;
  leaseHomes: (sessionKey: string, anchor: string) => string[];
  leaseHomesBySession: (sessionKey: string) => Array<{ anchor: string; file_path: string }>;
  leaseRetireAbsent: (
    now: number,
    path: string,
    snapshotId: number,
    validatedLineage?: ValidatedSnapshotLineage | null,
  ) => void;
  leaseRetireAbsentInRange: (
    now: number,
    path: string,
    snapshotHash: string,
    rangeBytesList: readonly Uint8Array[],
    resolveFullLineageBytes?: () => Uint8Array | null,
  ) => void;
  leaseDelete: (sessionKey: string, path: string) => void;
  leaseDeletePath: (path: string) => void;
  leaseWipe: (sessionKey: string) => void;
  metaGetReported: (sessionKey: string, path: string) => { reported: string | null } | undefined;
  metaUpsertReported: (
    sessionKey: string,
    path: string,
    reported: string,
    updatedAt: number,
  ) => void;
  metaClearReported: (sessionKey: string, path: string) => void;
  metaDelete: (sessionKey: string, path: string) => void;
  metaGetOutlineFolds: (
    sessionKey: string,
    path: string,
  ) => { outline_folds: string | null } | undefined;
  metaUpsertOutlineFolds: (
    sessionKey: string,
    path: string,
    folds: string | null,
    updatedAt: number,
  ) => void;
  metaDeletePath: (path: string) => void;
  metaWipe: (sessionKey: string) => void;
}

/** A served anchor's immutable line identity for one session and path (spec §3.1). */
export interface ServedLease {
  session_id: string;
  file_path: string;
  anchor: string;
  line_id: number;
  canon_hash: string;
  served_snapshot_hash: string;
  served_line_number: number;
  updated_at: number;
  retired_at: number | null;
}

interface LeaseGrant {
  anchor: string;
  lineId: number;
  canonHash: string;
  lineNumber: number;
}

interface LeaseSnapshot {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
}

interface LeaseLineageRow {
  anchor: string;
  line_id: number;
  canon_hash: string;
}

const LEASE_UPSERT_CHUNK = 400;
const GRANT_PAGE_MAX = 4096;

function inTransaction(db: DatabaseSync): boolean {
  // SAFETY: node:sqlite exposes `isTransaction` at runtime although DatabaseSync's public type omits it.
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}
const leaseUpsertStmts = new WeakMap<
  DatabaseSync,
  Map<number, ReturnType<DatabaseSync["prepare"]>>
>();

function leaseUpsertStatement(
  db: DatabaseSync,
  rowCount: number,
): ReturnType<DatabaseSync["prepare"]> {
  let perSize = leaseUpsertStmts.get(db);
  if (!perSize) {
    perSize = new Map();
    leaseUpsertStmts.set(db, perSize);
  }
  let stmt = perSize.get(rowCount);
  if (!stmt) {
    const values = Array.from({ length: rowCount }, () => "(?, ?, ?, ?, ?, ?, ?, ?, NULL)").join(
      ", ",
    );
    stmt = db.prepare(
      "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
        "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
        `VALUES ${values} ` +
        "ON CONFLICT (session_id, file_path, anchor) DO UPDATE SET " +
        "line_id = excluded.line_id, " +
        "canon_hash = excluded.canon_hash, " +
        "served_snapshot_hash = excluded.served_snapshot_hash, " +
        "served_line_number = excluded.served_line_number, " +
        "updated_at = excluded.updated_at, " +
        "retired_at = NULL",
    );
    perSize.set(rowCount, stmt);
  }
  return stmt;
}

const stmtsCache = new WeakMap<DatabaseSync, ServedStmts>();

function servedStmts(db: DatabaseSync): ServedStmts {
  return getCached(db, stmtsCache, buildStmts);
}

interface CachedServedMirror {
  readonly raw: string;
  readonly values: readonly (string | null)[];
}

/**
 * Hits are validated against the exact stored raw payload (or, for a dense row, its bound
 * snapshot identity), which determines the mirror decode, so a hit is valid by construction.
 * Every hashes-column write clears this bounded map as well.
 */
const SERVED_MIRROR_CACHE_MAX_ENTRIES = 8;
const servedMirrorCaches = new WeakMap<DatabaseSync, Map<string, CachedServedMirror>>();

function servedMirrorCache(db: DatabaseSync): Map<string, CachedServedMirror> {
  return getCached(db, servedMirrorCaches, () => new Map());
}

function servedMirrorCacheKey(sessionKey: string, path: string): string {
  return JSON.stringify([sessionKey, path]);
}

function invalidateServedMirrorCache(db: DatabaseSync): void {
  servedMirrorCaches.get(db)?.clear();
}

function forgetServedMirrorCacheKey(db: DatabaseSync, sessionKey: string, path: string): void {
  servedMirrorCaches.get(db)?.delete(servedMirrorCacheKey(sessionKey, path));
}

function buildStmts(db: DatabaseSync): ServedStmts {
  const metaGetHashesStmt = db.prepare(
    "SELECT hashes, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, updated_at FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const metaUpsertMirrorStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET hashes = excluded.hashes, mirror_mode = excluded.mirror_mode, mirror_snapshot_id = excluded.mirror_snapshot_id, mirror_snapshot_hash = excluded.mirror_snapshot_hash, updated_at = excluded.updated_at",
  );
  const metaGetBlockedStmt = db.prepare(
    "SELECT blocked_hashes FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const metaUpsertBlockedStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, blocked_hashes, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET blocked_hashes = excluded.blocked_hashes, updated_at = excluded.updated_at",
  );
  const metaClearBlockedStmt = db.prepare(
    "UPDATE served_session_meta SET blocked_hashes = NULL WHERE session_id = ? AND file_path = ?",
  );
  const metaGetEpochStmt = db.prepare(
    "SELECT epoch_id FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const metaUpsertEpochStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, epoch_id, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET epoch_id = excluded.epoch_id, updated_at = excluded.updated_at",
  );
  const metaPruneHashesOlderThanStmt = db.prepare(
    "UPDATE served_session_meta SET hashes = NULL, mirror_mode = NULL, mirror_snapshot_id = NULL, mirror_snapshot_hash = NULL WHERE (hashes IS NOT NULL OR mirror_mode IS NOT NULL) AND updated_at < ?",
  );
  const metaExpiredHashesExistStmt = db.prepare(
    "SELECT 1 AS one FROM served_session_meta WHERE (hashes IS NOT NULL OR mirror_mode IS NOT NULL) AND updated_at < ? LIMIT 1",
  );
  const metaRefreshMirrorUpdatedAtStmt = db.prepare(
    "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ? AND (hashes IS NOT NULL OR mirror_mode IS NOT NULL) AND updated_at < ?",
  );
  const lineageBySnapshotStmt = db.prepare(
    "SELECT snapshot_id, snapshot_hash, lineage, lineage_mode, line_count FROM file_snapshots WHERE snapshot_id = ?",
  );
  const lineageRowOf = (snapshotId: number) =>
    lineageBySnapshotStmt.get(snapshotId) as
      | {
          snapshot_id: number;
          snapshot_hash: string;
          lineage: Uint8Array | null;
          lineage_mode: string | null;
          line_count: number;
        }
      | undefined;
  const resolvedLineageOf = (snapshotId: number): Uint8Array | null => {
    const row = lineageRowOf(snapshotId);
    return row === undefined
      ? null
      : resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
  };
  const validatedLineageOf = (snapshotId: number): ValidatedSnapshotLineage | null => {
    const row = lineageRowOf(snapshotId);
    return row === undefined
      ? null
      : prepareSnapshotLineage(resolvedLineageOf(snapshotId), row.line_count, {
          snapshotId: row.snapshot_id,
          snapshotHash: row.snapshot_hash,
        });
  };
  const lineageAnchorsOf = (snapshotId: number): LeaseLineageRow[] => {
    const lineage = validatedLineageOf(snapshotId);
    if (lineage === null) return [];
    return decodeSnapshotLineageValidated(lineage).map((row) => ({
      anchor: row.anchor,
      line_id: row.lineId,
      canon_hash: String(row.canonHash),
    }));
  };
  const lineageForLines = (
    snapshotId: number,
    lineNumbers: readonly number[],
    resolvedRanges?: readonly ResolvedLineageRange[],
  ): LeaseLineageRow[] => {
    if (lineNumbers.length === 0) return [];
    const row = lineageRowOf(snapshotId);
    if (row === undefined) return [];
    const valid = [...new Set(lineNumbers)]
      .filter(
        (lineNumber) =>
          Number.isInteger(lineNumber) && lineNumber >= 1 && lineNumber <= row.line_count,
      )
      .sort((a, b) => a - b);
    if (valid.length === 0) return [];
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — resolve each contiguous run separately (never one min..max span): a multi-window read fetches only the chunks its windows overlap, and caller-resolved ranges (stat adoption) are decoded in place with no second resolution.
    const runs: Array<{ start: number; lines: number[] }> = [];
    for (const lineNumber of valid) {
      const last = runs[runs.length - 1];
      if (last !== undefined && lineNumber === last.start + last.lines.length)
        last.lines.push(lineNumber);
      else runs.push({ start: lineNumber, lines: [lineNumber] });
    }
    const rows: LeaseLineageRow[] = [];
    for (const run of runs) {
      const startIndex = run.start - 1;
      const endIndexExclusive = run.start + run.lines.length - 1;
      const covering = resolvedRanges?.find(
        (range) =>
          range.startIndex <= startIndex &&
          endIndexExclusive <=
            range.startIndex + range.bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE,
      );
      let rangeBytes: Uint8Array | null;
      let decodeBase: number;
      if (covering !== undefined) {
        rangeBytes = covering.bytes;
        decodeBase = covering.startIndex;
      } else if (resolvedRanges !== undefined) {
        return [];
      } else {
        rangeBytes = resolveSnapshotLineageRangeBytes(
          db,
          row.lineage_mode,
          row.lineage,
          row.line_count,
          startIndex,
          endIndexExclusive,
        );
        decodeBase = startIndex;
      }
      if (rangeBytes === null) return [];
      for (const line of decodeSnapshotLineageLines(
        rangeBytes,
        run.lines.map((lineNumber) => lineNumber - decodeBase),
      )) {
        rows.push({
          anchor: line.anchor,
          line_id: line.lineId,
          canon_hash: String(line.canonHash),
        });
      }
    }
    return rows;
  };
  const leaseListCanonStmt = db.prepare(
    "SELECT anchor, canon_hash FROM served_leases WHERE session_id = ? AND file_path = ?",
  );
  const snapshotByHashStmt = db.prepare(
    "SELECT snapshot_id, snapshot_hash, line_count FROM file_snapshots " +
      "WHERE path = ? AND snapshot_hash = ? AND committed = 1 AND anchor_generation = ?",
  );
  const leaseGetStmt = db.prepare(
    "SELECT session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, " +
      "served_line_number, updated_at, retired_at FROM served_leases " +
      "WHERE session_id = ? AND file_path = ? AND anchor = ?",
  );
  const leaseListStmt = db.prepare(
    "SELECT session_id, file_path, anchor, line_id, canon_hash, served_snapshot_hash, " +
      "served_line_number, updated_at, retired_at FROM served_leases " +
      "WHERE session_id = ? AND file_path = ? ORDER BY served_line_number ASC, anchor ASC",
  );
  const leaseHomesStmt = db.prepare(
    "SELECT DISTINCT file_path AS file_path FROM served_leases " +
      "WHERE session_id = ? AND anchor = ? ORDER BY file_path ASC",
  );
  const leaseHomesBySessionStmt = db.prepare(
    "SELECT DISTINCT anchor, file_path FROM served_leases " +
      "WHERE session_id = ? ORDER BY anchor ASC, file_path ASC",
  );
  const activeLeaseLineIdsStmt = db.prepare(
    "SELECT json_group_array(line_id) AS ids FROM served_leases " +
      "WHERE file_path = ? AND retired_at IS NULL AND line_id IS NOT NULL",
  );
  const retireLeaseLineStmt = db.prepare(
    "UPDATE served_leases SET retired_at = ? " +
      "WHERE file_path = ? AND retired_at IS NULL AND line_id IS NOT NULL AND line_id = ?",
  );
  const activeLeaseIdentitiesStmt = db.prepare(
    "SELECT line_id, served_snapshot_hash FROM served_leases " +
      "WHERE file_path = ? AND retired_at IS NULL AND line_id IS NOT NULL",
  );
  const retireOtherSnapshotLeaseLineStmt = db.prepare(
    "UPDATE served_leases SET retired_at = ? " +
      "WHERE file_path = ? AND retired_at IS NULL AND line_id IS NOT NULL AND line_id = ? AND served_snapshot_hash != ?",
  );
  // Ref: https://github.com/Rianico/pi-better-edit/issues/395
  const leaseRefreshSnapshotHashStmt = db.prepare(
    "UPDATE served_leases SET served_snapshot_hash = ?, updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND retired_at IS NULL",
  );
  const leaseDeleteStmt = db.prepare(
    "DELETE FROM served_leases WHERE session_id = ? AND file_path = ?",
  );
  const leaseDeletePathStmt = db.prepare("DELETE FROM served_leases WHERE file_path = ?");
  const leaseWipeStmt = db.prepare("DELETE FROM served_leases WHERE session_id = ?");
  const metaGetReportedStmt = db.prepare(
    "SELECT reported FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const metaUpsertReportedStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, reported, updated_at) " +
      "VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET " +
      "reported = excluded.reported, updated_at = excluded.updated_at",
  );
  const metaClearReportedStmt = db.prepare(
    "UPDATE served_session_meta SET reported = NULL WHERE session_id = ? AND file_path = ?",
  );
  const metaDeleteStmt = db.prepare(
    "DELETE FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const metaDeletePathStmt = db.prepare("DELETE FROM served_session_meta WHERE file_path = ?");
  const metaGetOutlineFoldsStmt = db.prepare(
    "SELECT outline_folds FROM served_session_meta WHERE session_id = ? AND file_path = ?",
  );
  const metaUpsertOutlineFoldsStmt = db.prepare(
    "INSERT INTO served_session_meta (session_id, file_path, outline_folds, updated_at) " +
      "VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, file_path) DO UPDATE SET " +
      "outline_folds = excluded.outline_folds, updated_at = excluded.updated_at",
  );
  const metaWipeStmt = db.prepare("DELETE FROM served_session_meta WHERE session_id = ?");
  const existingLeaseIdentitiesStmt = db.prepare(
    "SELECT anchor, line_id, canon_hash, served_snapshot_hash, served_line_number, retired_at, updated_at " +
      "FROM served_leases WHERE session_id = ? AND file_path = ? AND retired_at IS NULL LIMIT ?",
  );
  existingLeaseIdentitiesStmt.setReturnArrays(true);
  const refreshLeaseTimestampsStmt = db.prepare(
    "UPDATE served_leases SET updated_at = ? " +
      "WHERE session_id = ? AND file_path = ? AND retired_at IS NULL AND updated_at < ?",
  );
  const refreshExistingLeases = (
    sessionKey: string,
    path: string,
    snapshotHash: string,
    updatedAt: number,
    grants: readonly LeaseGrant[],
  ): boolean => {
    if (!inTransaction(db)) return false;
    const rawExisting = existingLeaseIdentitiesStmt.all(sessionKey, path, grants.length + 1);
    // SAFETY: `setReturnArrays(true)` yields rows in the SELECT's exact column order.
    const existing = rawExisting as unknown as Array<
      [string, number, string, string, number, number | null, number]
    >;
    if (existing.length !== grants.length) return false;
    const refreshBefore = updatedAt - SERVED_LEASE_REFRESH_INTERVAL_MS;
    let needsRefresh = false;
    const byAnchor = new Map<
      string,
      [string, number, string, string, number, number | null, number]
    >();
    for (const row of existing) byAnchor.set(row[0], row);
    for (const grant of grants) {
      const row = byAnchor.get(grant.anchor);
      if (
        row === undefined ||
        row[1] !== grant.lineId ||
        row[2] !== grant.canonHash ||
        row[3] !== snapshotHash ||
        row[4] !== grant.lineNumber ||
        row[5] !== null
      ) {
        return false;
      }
      if (row[6] < refreshBefore) needsRefresh = true;
      byAnchor.delete(grant.anchor);
    }
    if (byAnchor.size !== 0) return false;
    if (needsRefresh) {
      refreshLeaseTimestampsStmt.run(updatedAt, sessionKey, path, refreshBefore);
    }
    return true;
  };
  return {
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `hashes`.
    metaGetHashes: (...params) =>
      metaGetHashesStmt.get(...params) as
        | {
            hashes: string | null;
            mirror_mode: string | null;
            mirror_snapshot_id: number | null;
            mirror_snapshot_hash: string | null;
            updated_at: number;
          }
        | undefined,
    metaUpsertMirror: (sessionKey, path, mode, snapshotId, snapshotHash, payload, updatedAt) => {
      try {
        withBusyRetry(() => {
          metaUpsertMirrorStmt.run(
            sessionKey,
            path,
            payload,
            mode,
            snapshotId,
            snapshotHash,
            updatedAt,
          );
        });
      } finally {
        forgetServedMirrorCacheKey(db, sessionKey, path);
      }
    },
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `blocked_hashes`.
    metaGetBlocked: (...params) =>
      metaGetBlockedStmt.get(...params) as { blocked_hashes: string | null } | undefined,
    metaUpsertBlocked: (sessionKey, path, blocked, updatedAt) => {
      withBusyRetry(() => {
        metaUpsertBlockedStmt.run(sessionKey, path, blocked, updatedAt);
      });
    },
    metaClearBlocked: (sessionKey, path) => {
      withBusyRetry(() => {
        metaClearBlockedStmt.run(sessionKey, path);
      });
    },
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `epoch_id`.
    metaGetEpoch: (...params) =>
      metaGetEpochStmt.get(...params) as { epoch_id: string | null } | undefined,
    metaUpsertEpoch: (sessionKey, path, epochId, updatedAt) => {
      withBusyRetry(() => {
        metaUpsertEpochStmt.run(sessionKey, path, epochId, updatedAt);
      });
    },
    metaPruneHashesOlderThan: (updatedBefore) => {
      try {
        withBusyRetry(() => {
          metaPruneHashesOlderThanStmt.run(updatedBefore);
        });
      } finally {
        invalidateServedMirrorCache(db);
      }
    },
    metaExpiredHashesExist: (updatedBefore) =>
      metaExpiredHashesExistStmt.get(updatedBefore) !== undefined,
    metaRefreshMirrorUpdatedAt: (sessionKey, path, updatedAt, refreshBefore) => {
      withBusyRetry(() => {
        metaRefreshMirrorUpdatedAtStmt.run(updatedAt, sessionKey, path, refreshBefore);
      });
    },
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly these columns.
    snapshotByHash: (path: string, snapshotHash: string) =>
      snapshotByHashStmt.get(path, snapshotHash, ANCHOR_GENERATION) as LeaseSnapshot | undefined,
    lineageForLines,
    lineageAnchorsOf,
    snapshotAnchorsMatch: (snapshotId, anchors) => {
      const bytes = resolvedLineageOf(snapshotId);
      return bytes !== null && snapshotLineageAnchorsMatch(bytes, anchors);
    },
    snapshotDedupedMirrorMatch: (snapshotId, values) => {
      const bytes = resolvedLineageOf(snapshotId);
      return bytes !== null && snapshotLineageDedupedMirrorEquals(bytes, values);
    },
    snapshotDisplacedAnchors: (snapshotId, keep) => {
      const bytes = resolvedLineageOf(snapshotId);
      return bytes === null ? null : snapshotLineageDisplacedAnchors(bytes, keep);
    },
    snapshotLineageValid: (snapshotId) => resolvedLineageOf(snapshotId) !== null,
    snapshotAnchorStrings: (snapshotId) => {
      const lineage = validatedLineageOf(snapshotId);
      if (lineage === null) return undefined;
      const anchors: string[] = [];
      visitValidatedSnapshotLineage(lineage, (_index, _lineId, _canonHash, anchor) => {
        anchors.push(anchor);
      });
      return anchors;
    },
    streamLineageAnchors: (snapshotId, visit) => {
      const lineage = validatedLineageOf(snapshotId);
      if (lineage === null) return;
      visitValidatedSnapshotLineage(lineage, (_index, lineId, canonHash, anchor) => {
        visit(anchor, lineId, canonHash);
      });
    },
    leaseUpsertMany: (sessionKey, path, snapshotHash, updatedAt, grants) => {
      if (grants.length === 0) return false;
      return withBusyRetry(() => {
        if (refreshExistingLeases(sessionKey, path, snapshotHash, updatedAt, grants)) return true;
        for (let i = 0; i < grants.length; i += LEASE_UPSERT_CHUNK) {
          const chunk = grants.slice(i, i + LEASE_UPSERT_CHUNK);
          const params: (string | number)[] = [];
          for (const grant of chunk) {
            params.push(
              sessionKey,
              path,
              grant.anchor,
              grant.lineId,
              grant.canonHash,
              snapshotHash,
              grant.lineNumber,
              updatedAt,
            );
          }
          leaseUpsertStatement(db, chunk.length).run(...params);
        }
        return false;
      });
    },
    leaseRefreshSnapshotHash: (sessionKey, path, snapshotHash, updatedAt) => {
      withBusyRetry(() => {
        leaseRefreshSnapshotHashStmt.run(snapshotHash, updatedAt, sessionKey, path);
      });
    },
    leaseGet: (...params) => leaseGetStmt.get(...params) as ServedLease | undefined,
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly these columns.
    leaseList: (...params) => leaseListStmt.all(...params) as unknown as ServedLease[],
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly these columns.
    leaseCanonHashes: (...params) =>
      leaseListCanonStmt.all(...params) as unknown as Array<{ anchor: string; canon_hash: string }>,
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `file_path`.
    leaseHomes: (sessionKey, anchor) =>
      (leaseHomesStmt.all(sessionKey, anchor) as unknown as Array<{ file_path: string }>).map(
        (row) => row.file_path,
      ),
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `anchor`, `file_path`.
    leaseHomesBySession: (sessionKey) =>
      leaseHomesBySessionStmt.all(sessionKey) as unknown as Array<{
        anchor: string;
        file_path: string;
      }>,
    leaseRetireAbsent: (now, path, snapshotId, validatedLineage) => {
      // SAFETY: the aggregate SELECT names exactly `ids`, a JSON array of INTEGER `line_id` values.
      const activeRow = activeLeaseLineIdsStmt.get(path) as { ids: string | null } | undefined;
      if (activeRow === undefined || activeRow.ids === null) return;
      // SAFETY: `json_group_array` over `line_id INTEGER NOT NULL` always yields a JSON number array.
      const active = JSON.parse(activeRow.ids) as unknown as number[];
      if (active.length === 0) return;
      const activeIds = new Set(active);
      let lineage: ValidatedSnapshotLineage | null;
      if (validatedLineage === undefined) {
        lineage = validatedLineageOf(snapshotId);
      } else if (validatedLineage === null) {
        lineage = null;
      } else {
        const target = lineageRowOf(snapshotId);
        lineage =
          target !== undefined &&
          validatedSnapshotLineageMatches(
            validatedLineage,
            target.snapshot_id,
            target.snapshot_hash,
          )
            ? validatedLineage
            : null;
      }
      const liveLineIds =
        lineage === null ? new Set<number>() : snapshotLineageLineIdsPresentIn(lineage, activeIds);
      for (const lineId of activeIds) {
        if (liveLineIds.has(lineId)) continue;
        retireLeaseLineStmt.run(now, path, lineId);
      }
    },
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — stat-adoption retirement; the proof rule (complete-lineage absence, lazy full resolution) is documented at the implementation below.
    leaseRetireAbsentInRange: (
      now,
      path,
      snapshotHash,
      rangeBytesList,
      resolveFullLineageBytes,
    ) => {
      const active = activeLeaseIdentitiesStmt.all(path) as {
        line_id: number;
        served_snapshot_hash: string;
      }[];
      if (active.length === 0) return;
      const candidateIds = new Set<number>();
      for (const row of active) {
        if (row.served_snapshot_hash !== snapshotHash) candidateIds.add(row.line_id);
      }
      if (candidateIds.size === 0) return;
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — retirement proof rule: absence from the SERVED ranges alone proves nothing about a line_id outside them (it may be live elsewhere in the snapshot, e.g. another session's lease surviving a restamp), so a candidate is retired only when proven absent from the COMPLETE snapshot lineage. The full lineage is resolved lazily, only when an out-of-range candidate exists; when it cannot be resolved (or no served range was validated), retirement defers to the materialize path (`leaseRetireAbsent`) and no lease is touched. Same-snapshot leases are excluded here: their membership is the materialize path's verdict, never inferred from a page.
      if (rangeBytesList.every((bytes) => bytes.byteLength === 0)) return;
      const liveInRange = new Set<number>();
      for (const bytes of rangeBytesList) {
        for (const lineId of snapshotLineageRangeLineIdsPresent(bytes, candidateIds))
          liveInRange.add(lineId);
      }
      const unproven = new Set([...candidateIds].filter((lineId) => !liveInRange.has(lineId)));
      if (unproven.size === 0 || resolveFullLineageBytes === undefined) return;
      const fullBytes = resolveFullLineageBytes();
      if (fullBytes === null) return;
      const liveInFull = snapshotLineageRangeLineIdsPresent(fullBytes, unproven);
      for (const lineId of unproven) {
        if (liveInFull.has(lineId)) continue;
        retireOtherSnapshotLeaseLineStmt.run(now, path, lineId, snapshotHash);
      }
    },
    leaseDelete: (sessionKey, path) => {
      withBusyRetry(() => {
        leaseDeleteStmt.run(sessionKey, path);
      });
    },
    leaseDeletePath: (path) => {
      withBusyRetry(() => {
        leaseDeletePathStmt.run(path);
      });
    },
    leaseWipe: (sessionKey) => {
      withBusyRetry(() => {
        leaseWipeStmt.run(sessionKey);
      });
    },
    metaGetReported: (...params) =>
      metaGetReportedStmt.get(...params) as { reported: string | null } | undefined,
    metaUpsertReported: (sessionKey, path, reported, updatedAt) => {
      withBusyRetry(() => {
        metaUpsertReportedStmt.run(sessionKey, path, reported, updatedAt);
      });
    },
    metaClearReported: (sessionKey, path) => {
      withBusyRetry(() => {
        metaClearReportedStmt.run(sessionKey, path);
      });
    },
    metaDelete: (sessionKey, path) => {
      try {
        withBusyRetry(() => {
          metaDeleteStmt.run(sessionKey, path);
        });
      } finally {
        forgetServedMirrorCacheKey(db, sessionKey, path);
      }
    },
    metaDeletePath: (path) => {
      try {
        withBusyRetry(() => {
          metaDeletePathStmt.run(path);
        });
      } finally {
        invalidateServedMirrorCache(db);
      }
    },
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `outline_folds`.
    metaGetOutlineFolds: (...params) =>
      metaGetOutlineFoldsStmt.get(...params) as { outline_folds: string | null } | undefined,
    metaUpsertOutlineFolds: (sessionKey, path, folds, updatedAt) => {
      withBusyRetry(() => {
        metaUpsertOutlineFoldsStmt.run(sessionKey, path, folds, updatedAt);
      });
    },
    metaWipe: (sessionKey) => {
      try {
        withBusyRetry(() => {
          metaWipeStmt.run(sessionKey);
        });
      } finally {
        invalidateServedMirrorCache(db);
      }
    },
  };
}

export function ensureServedSchema(db: DatabaseSync): void {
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
  // SAFETY: node:sqlite returns untyped rows; the PRAGMA lists exactly `name`.
  const columns = new Set(
    (db.prepare("PRAGMA table_info(served_session_meta)").all() as { name: string }[]).map(
      (row) => row.name,
    ),
  );
  const additions: readonly (readonly [string, string])[] = [
    ["mirror_mode", "TEXT"],
    ["mirror_snapshot_id", "INTEGER"],
    ["mirror_snapshot_hash", "TEXT"],
  ];
  for (const [column, definition] of additions) {
    if (columns.has(column)) continue;
    // pi-lens-ignore: sql-injection -- column/definition come from the closed literal list above
    db.exec(`ALTER TABLE served_session_meta ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * The `meta` key recording when the served-mirror prune last removed rows — the periodic item's own
 * record of its last run, read through `due` and written by `markRun` (#87c).
 */
const SERVED_PRUNE_META_KEY = "served_prune_at";

/**
 * The served-mirror TTL prune — a PERIODIC item of the store open (#87c), not a per-open one: an `UPDATE` takes the store's write
 * lock even when its predicate matches no row, so a healthy stamp-matching open would contend for one here. The item is asked only
 * when due, it clears only when there is something to clear, and a damaged store skips it (the janitor owns recovery).
 *
 * WHAT IT RELAXES: retention moves from "every open" to the cadence in `SERVED_PRUNE_INTERVAL_MS`, so an expired mirror can live
 * `SERVED_TTL_MS` plus that interval. The timer earns its place because the guard it skips scans the mirror whenever nothing is
 * expired (no index covers `updated_at`); the measured medians and the sizing argument are in that constant's WHY block.
 *
 * SEMANTICS ARE UNCHANGED: the same predicate with the same cutoff (`updated_at < now - SERVED_TTL_MS`) is asked as an existence
 * question before it is asked as an update, the same mirror state is cleared, and the run stamp is written only by a run that cleared some.
 */
function pruneExpiredMirrorRows(db: DatabaseSync): void {
  const now = Date.now();
  if (!due(db, SERVED_PRUNE_META_KEY, SERVED_PRUNE_INTERVAL_MS, now)) return;
  const cutoff = now - SERVED_TTL_MS;
  try {
    const stmts = servedStmts(db);
    if (!stmts.metaExpiredHashesExist(cutoff)) return;
    stmts.metaPruneHashesOlderThan(cutoff);
    markRun(db, SERVED_PRUNE_META_KEY, now);
  } catch (error) {
    reportDiagnostic("served-session", "Skipped the served-mirror prune:", error);
  }
}

onStoreOpen((db) => {
  ensureServedSchema(db);
  pruneExpiredMirrorRows(db);
  vacuumSnapshots(db);
});

function isValidHashList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const h of value) {
    if (typeof h !== "string" || !HASH_RE.test(h)) return false;
  }
  return true;
}

function buildServedHashIndex(updated: (string | null)[]): Map<string, number> {
  const index = new Map<string, number>();
  for (let i = 0; i < updated.length; i++) {
    const h = updated[i];
    if (h === null) continue;
    const prev = index.get(h);
    if (prev !== undefined) updated[prev] = null;
    index.set(h, i);
  }
  return index;
}

function validateServedEntry(entry: { position: number; hash: string | null }): void {
  if (!Number.isInteger(entry.position) || entry.position < 0)
    throw new TypeError(`Invalid served position: ${entry.position}`);
  if (entry.hash !== null && !isAnchorSpelling(entry.hash))
    throw new TypeError(`Invalid served hash: ${String(entry.hash)}`);
}

function applySingleServedEntry(
  updated: (string | null)[],
  entry: { position: number; hash: string | null },
  index: Map<string, number>,
): void {
  const oldLength = updated.length;
  if (oldLength <= entry.position) {
    updated.length = entry.position + 1;
    updated.fill(null, oldLength);
  }
  if (entry.hash !== null) {
    const existing = index.get(entry.hash);
    if (existing !== undefined && existing !== entry.position) {
      updated[existing] = null;
      index.delete(entry.hash);
    }
    const oldAtPos = updated[entry.position];
    if (oldAtPos !== null && oldAtPos !== entry.hash) index.delete(oldAtPos);
    index.set(entry.hash, entry.position);
  } else {
    const oldAtPos = updated[entry.position];
    if (oldAtPos !== null) index.delete(oldAtPos);
  }
  updated[entry.position] = entry.hash;
}

function patchServed(
  updated: (string | null)[],
  entries: ReadonlyArray<{ position: number; hash: string | null }>,
): (string | null)[] {
  let denseFromZero = true;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.position !== i) {
      denseFromZero = false;
      break;
    }
  }
  if (denseFromZero && entries.length >= updated.length) {
    const out: (string | null)[] = [];
    out.length = entries.length;
    const index = new Map<string, number>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      validateServedEntry(entry);
      const hash = entry.hash;
      if (hash !== null) {
        const prev = index.get(hash);
        if (prev !== undefined && prev !== i) out[prev] = null;
        index.set(hash, i);
      }
      out[i] = hash;
    }
    while (out.length > 0 && out.at(-1) === null) out.pop();
    return out;
  }
  const index = buildServedHashIndex(updated);
  for (const entry of entries) {
    validateServedEntry(entry);
    applySingleServedEntry(updated, entry, index);
  }
  while (updated.length > 0 && updated.at(-1) === null) updated.pop();
  return updated;
}

function patchServedDenseHashes(
  before: readonly (string | null)[],
  hashes: readonly string[],
  shape: TruncatedServeShape | undefined,
): (string | null)[] {
  for (let i = 0; i < hashes.length; i++) {
    if (!isAnchorSpelling(hashes[i])) {
      throw new TypeError(`Invalid served hash: ${String(hashes[i])}`);
    }
  }
  let shapedLength = before.length;
  if (shape !== undefined && shapedLength > shape.lineCount) shapedLength = shape.lineCount;
  if (shapedLength <= hashes.length) {
    const out: (string | null)[] = [];
    out.length = hashes.length;
    const index = new Map<string, number>();
    for (let i = 0; i < hashes.length; i++) {
      const hash = hashes[i]!;
      const prev = index.get(hash);
      if (prev !== undefined && prev !== i) out[prev] = null;
      index.set(hash, i);
      out[i] = hash;
    }
    return out;
  }
  const updated = shape ? shapeMirror(before, shape) : [...before];
  const index = buildServedHashIndex(updated);
  for (let i = 0; i < hashes.length; i++) {
    const hash = hashes[i]!;
    const existing = index.get(hash);
    if (existing !== undefined && existing !== i) {
      updated[existing] = null;
      index.delete(hash);
    }
    const oldAtPos = updated[i];
    if (oldAtPos !== null && oldAtPos !== hash) index.delete(oldAtPos);
    index.set(hash, i);
    updated[i] = hash;
  }
  while (updated.length > 0 && updated.at(-1) === null) updated.pop();
  return updated;
}

/**
 * Drop every served fact for one (session, path): the exposure row, its identity leases and its
 * drift-notice dedup set. They are one fact split across two tables, so they are dropped
 * together — a surviving lease would let an anchor the session no longer validly holds resolve
 * instead of failing E_STALE_ANCHOR (spec §3.1 fail-closed).
 */
function dropServedState(store: HashStore, sessionKey: string, path: string): void {
  const drop = () => {
    const stmts = servedStmts(store.db);
    stmts.leaseDelete(sessionKey, path);
    stmts.metaDelete(sessionKey, path);
  };
  // SAFETY: `isTransaction` is an experimental `node:sqlite` field the read tolerates as absent
  // SAFETY: (`undefined` reads as not-in-transaction); the read is a boolean guard.
  const inTransaction = (store.db as unknown as { isTransaction?: boolean }).isTransaction === true;
  if (inTransaction) drop();
  else withStore(drop);
  clearPath(sessionKey, path);
}

const EMPTY_SERVED_MIRROR: readonly (string | null)[] = Object.freeze([]);

function cachedServedMirror(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  raw: string,
): readonly (string | null)[] | undefined {
  const cache = servedMirrorCache(db);
  const key = servedMirrorCacheKey(sessionKey, path);
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  if (entry.raw !== raw) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.values;
}

function rememberServedMirror(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  raw: string,
  values: readonly (string | null)[],
): void {
  const cache = servedMirrorCache(db);
  const key = servedMirrorCacheKey(sessionKey, path);
  cache.delete(key);
  cache.set(key, { raw, values });
  while (cache.size > SERVED_MIRROR_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

interface MirrorRowView {
  readonly values: readonly (string | null)[];
  readonly mode: string | null;
  readonly snapshotId: number | null;
  readonly snapshotHash: string | null;
  /** Authoritative row length; for a non-materialized dense meta read `values` stays empty. */
  readonly lineCount: number;
  /** Stored `updated_at` (0 for an absent row); drives the dense TTL refresh. */
  readonly updatedAt: number;
  /** True only when this read dropped corrupt served state (leases included); absent-row reads stay false. */
  readonly invalidated?: boolean;
}

const EMPTY_MIRROR_VIEW: MirrorRowView = {
  values: EMPTY_SERVED_MIRROR,
  mode: null,
  snapshotId: null,
  snapshotHash: null,
  lineCount: 0,
  updatedAt: 0,
};

/** The view returned after a fail-closed drop: callers that mirror-only must re-grant, because the drop deleted the leases their materialization granted. */
const INVALIDATED_MIRROR_VIEW: MirrorRowView = { ...EMPTY_MIRROR_VIEW, invalidated: true };

/**
 * SAFETY: the stored mirror row as a frozen view plus its representation binding. A dense row is
 * derived from its bound committed snapshot — re-verified by path, hash and id on every read, so a
 * missing, mismatched or corrupt binding drops the served state instead of serving wrong anchors.
 * Payload rows (legacy array or spans) decode by sniffed form. Callers that hand an array outside
 * the module use `getServedInner`, which returns a fresh copy — load-then-mutate isolation
 * is a tested contract, so the copy-on-read stays.
 */
function readMirrorRow(
  store: HashStore,
  sessionKey: string,
  path: string,
  options?: { materializeDense?: boolean; neverDrop?: boolean },
): MirrorRowView {
  // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — meta-only reads and writer-internal materializing reads NEVER drop: they run inside the materialization transaction (possibly after leases were granted), and dropping would delete those leases plus the meta row (blocked/epoch) that the mirror upsert in the same transaction does not restore. Corruption instead surfaces as the INVALIDATED marker (empty values): the writer overwrites the corrupt binding, and a true fail-closed read (no `neverDrop`) still drops.
  const noDrop = options?.materializeDense === false || options?.neverDrop === true;
  const corrupt = (): MirrorRowView => {
    if (!noDrop) dropServedState(store, sessionKey, path);
    return INVALIDATED_MIRROR_VIEW;
  };
  const stmts = servedStmts(store.db);
  const row = stmts.metaGetHashes(sessionKey, path);
  if (!row) return EMPTY_MIRROR_VIEW;
  if (row.mirror_mode === "dense") {
    const { mirror_snapshot_id: snapshotId, mirror_snapshot_hash: snapshotHash } = row;
    // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — dense rows carry no payload; non-NULL hashes fails closed as corrupt.
    if (row.hashes !== null) {
      return corrupt();
    }
    if (snapshotId === null || snapshotHash === null) {
      return corrupt();
    }
    const bound = stmts.snapshotByHash(path, snapshotHash);
    if (!bound || bound.snapshot_id !== snapshotId) {
      return corrupt();
    }
    const raw = `dense:${snapshotId}:${snapshotHash}`;
    const cached = cachedServedMirror(store.db, sessionKey, path, raw);
    if (cached !== undefined) {
      return {
        values: cached,
        mode: "dense",
        snapshotId,
        snapshotHash,
        lineCount: bound.line_count,
        updatedAt: row.updated_at,
      };
    }
    if (options?.materializeDense === false) {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — a meta-only dense view must not bless corrupt/detached lineage: validate (scan-only, no copy) and read as invalidated, so no caller can displaced-retire or early-return `alreadyBound` off garbage bytes. Never drops (see `noDrop`): the write that follows overwrites the binding, and a materializing read still drops fail-closed.
      if (!stmts.snapshotLineageValid(snapshotId)) return INVALIDATED_MIRROR_VIEW;
      return {
        values: EMPTY_SERVED_MIRROR,
        mode: "dense",
        snapshotId,
        snapshotHash,
        lineCount: bound.line_count,
        updatedAt: row.updated_at,
      };
    }
    let anchors: string[] | undefined;
    try {
      anchors = stmts.snapshotAnchorStrings(snapshotId);
    } catch {
      anchors = undefined;
    }
    if (anchors === undefined || anchors.length !== bound.line_count) {
      return corrupt();
    }
    const values = Object.freeze(dedupServedAnchors(anchors));
    rememberServedMirror(store.db, sessionKey, path, raw, values);
    return {
      values,
      mode: "dense",
      snapshotId,
      snapshotHash,
      lineCount: bound.line_count,
      updatedAt: row.updated_at,
    };
  }
  if (row.hashes === null) return EMPTY_MIRROR_VIEW;
  const cached = cachedServedMirror(store.db, sessionKey, path, row.hashes);
  if (cached !== undefined) {
    return {
      values: cached,
      mode: row.mirror_mode,
      snapshotId: null,
      snapshotHash: null,
      lineCount: cached.length,
      updatedAt: row.updated_at,
    };
  }
  let parsed: (string | null)[] | undefined;
  try {
    parsed = decodeMirrorPayload(row.hashes);
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) {
    const values = Object.freeze(parsed);
    rememberServedMirror(store.db, sessionKey, path, row.hashes, values);
    return {
      values,
      mode: row.mirror_mode,
      snapshotId: null,
      snapshotHash: null,
      lineCount: values.length,
      updatedAt: row.updated_at,
    };
  }
  return corrupt();
}

function readServedMirror(
  store: HashStore,
  sessionKey: string,
  path: string,
): readonly (string | null)[] {
  return readMirrorRow(store, sessionKey, path).values;
}

function getServedInner(store: HashStore, sessionKey: string, path: string): (string | null)[] {
  return [...readServedMirror(store, sessionKey, path)];
}

function upsertMirrorSpans(
  store: HashStore,
  sessionKey: string,
  path: string,
  values: readonly (string | null)[],
): void {
  const payload = encodeSpansPayload(values);
  servedStmts(store.db).metaUpsertMirror(
    sessionKey,
    path,
    "spans",
    null,
    null,
    payload,
    Date.now(),
  );
  rememberServedMirror(store.db, sessionKey, path, payload, Object.freeze([...values]));
}

function upsertMirrorDense(
  store: HashStore,
  sessionKey: string,
  path: string,
  snapshotId: number,
  snapshotHash: string,
  mirrorValues?: readonly (string | null)[],
): void {
  servedStmts(store.db).metaUpsertMirror(
    sessionKey,
    path,
    "dense",
    snapshotId,
    snapshotHash,
    null,
    Date.now(),
  );
  if (mirrorValues !== undefined) {
    rememberServedMirror(
      store.db,
      sessionKey,
      path,
      `dense:${snapshotId}:${snapshotHash}`,
      Object.freeze([...mirrorValues]),
    );
  }
}

/**
 * Bind `values` dense to `contentHash`'s committed snapshot when they are exactly its
 * duplicate-resolved lineage; write nothing and return false otherwise (no spans fallback —
 * the unchanged-mirror upgrade path in `recordEpoch` writes spans only for a changed mirror).
 */
function bindDenseMirrorIfMatches(
  store: HashStore,
  sessionKey: string,
  path: string,
  values: readonly (string | null)[],
  contentHash: string,
): boolean {
  if (values.length === 0) return false;
  const stmts = servedStmts(store.db);
  const snapshot = stmts.snapshotByHash(path, contentHash);
  if (!snapshot || snapshot.line_count !== values.length) return false;
  if (!stmts.snapshotDedupedMirrorMatch(snapshot.snapshot_id, values)) return false;
  upsertMirrorDense(store, sessionKey, path, snapshot.snapshot_id, snapshot.snapshot_hash, values);
  return true;
}

/**
 * SAFETY: store a materialized mirror in its cheapest exact form: dense-bound to `contentHash`'s
 * committed snapshot when the values are exactly that snapshot's duplicate-resolved lineage,
 * spans otherwise. The equality check is elementwise over the already-materialized values, so
 * binding can never change what a later load returns.
 */
function upsertMirrorValues(
  store: HashStore,
  sessionKey: string,
  path: string,
  values: readonly (string | null)[],
  contentHash?: string,
): void {
  if (
    contentHash !== undefined &&
    bindDenseMirrorIfMatches(store, sessionKey, path, values, contentHash)
  ) {
    return;
  }
  upsertMirrorSpans(store, sessionKey, path, values);
}

function upsertServedInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  entries: Array<{ position: number; hash: string | null }>,
): void {
  if (entries.length === 0) return;
  withStore(() => {
    const updated = patchServed([...readServedMirror(store, sessionKey, path)], entries);
    upsertMirrorSpans(store, sessionKey, path, updated);
  });
  grantLeasesForRows(store, sessionKey, path, entries);
}

interface TruncatedServeShape {
  lineCount: number;
  clearFrom?: number;
}

type ServedMirrorWrite =
  | {
      rows: ReadonlyArray<{ position: number; hash: string | null }>;
      denseHashes?: never;
      contentHash?: string;
    }
  | {
      denseHashes: readonly string[];
      rows?: never;
      snapshotHash?: string;
    };

/** Clamp (`lineCount`) and clear (`clearFrom`) a served mirror, leaving the caller's copy intact. */
function shapeMirror(
  mirror: readonly (string | null)[],
  shape: TruncatedServeShape,
): (string | null)[] {
  const shaped = [...mirror];
  if (shaped.length > shape.lineCount) shaped.length = shape.lineCount;
  if (shape.clearFrom !== undefined) shaped.fill(null, shape.clearFrom);
  return shaped;
}

/**
 * SAFETY: the snapshot binding a dense write may take (#455): the named snapshot is committed for
 * this path, its line count is the hashes length, its packed lineage anchors equal the hashes
 * byte-for-byte, and the legacy patch would have taken its pure-dense branch (shaped length not
 * beyond the hashes). Anything else returns null and the caller materializes via the legacy patch.
 */
function denseMirrorBinding(
  store: HashStore,
  path: string,
  hashes: readonly string[],
  snapshotHash: string | undefined,
  shape: TruncatedServeShape | undefined,
  beforeLength: number,
): { snapshotId: number; snapshotHash: string } | null {
  if (snapshotHash === undefined) return null;
  if (shape !== undefined ? shape.lineCount !== hashes.length : beforeLength > hashes.length) {
    return null;
  }
  const stmts = servedStmts(store.db);
  const snapshot = stmts.snapshotByHash(path, snapshotHash);
  if (!snapshot || snapshot.line_count !== hashes.length) return null;
  if (!stmts.snapshotAnchorsMatch(snapshot.snapshot_id, hashes)) return null;
  return { snapshotId: snapshot.snapshot_id, snapshotHash: snapshot.snapshot_hash };
}

/**
 * SAFETY: the shared transaction body of every serve-mirror write (CAND-3): read the current
 * mirror, apply the truncated-serve `shape` and the served rows (or bind a dense write to its
 * snapshot), upsert unless the result is a no-op, and retire displaced anchors. Runs inside the
 * caller's already-open transaction; a no-op unshaped mirror skips upsert and retirement alike.
 */
function writeServeMirrorInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  write: ServedMirrorWrite,
  shape?: TruncatedServeShape,
  provenBinding?: { snapshotId: number; snapshotHash: string; lineCount: number },
): boolean {
  const meta = readMirrorRow(store, sessionKey, path, { materializeDense: false });
  let invalidated = meta.invalidated === true;
  const materializedBefore = (): readonly (string | null)[] => {
    if (meta.mode === "dense" && meta.values.length !== meta.lineCount) {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — writer-internal read: never drop (the write below overwrites any corrupt binding in this transaction; dropping would delete leases/meta the materialization owns).
      const view = readMirrorRow(store, sessionKey, path, { neverDrop: true });
      if (view.invalidated === true) invalidated = true;
      return view.values;
    }
    return meta.values;
  };
  if (write.rows !== undefined) {
    if (
      write.contentHash !== undefined &&
      meta.mode === "dense" &&
      meta.snapshotHash === write.contentHash &&
      meta.snapshotId !== null &&
      write.rows.length === meta.lineCount &&
      (shape === undefined || shape.lineCount >= meta.lineCount) &&
      write.rows.every((row, index) => row.position === index && row.hash !== null)
    ) {
      const candidate = dedupServedAnchors(write.rows.map((row) => row.hash!));
      if (
        candidate[candidate.length - 1] !== null &&
        servedStmts(store.db).snapshotDedupedMirrorMatch(meta.snapshotId, candidate)
      ) {
        return invalidated;
      }
    }
    const before = materializedBefore();
    const updated = patchServed(shape ? shapeMirror(before, shape) : [...before], write.rows);
    const isNoOp = before.length === updated.length && before.every((v, i) => v === updated[i]);
    if (!isNoOp) {
      upsertMirrorSpans(store, sessionKey, path, updated);
      const disp = displacedHashes(before, updated);
      if (disp.size > 0) addRetiredAnchors(store, sessionKey, path, disp);
    }
    return invalidated;
  }
  const hashes = write.denseHashes;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — a proven binding is honored only after re-checking its packed anchors equal the hashes record-for-record; hash+lineCount+shape alone never trust it.
  const proven =
    provenBinding !== undefined &&
    write.snapshotHash === provenBinding.snapshotHash &&
    provenBinding.lineCount === hashes.length &&
    servedStmts(store.db).snapshotAnchorsMatch(provenBinding.snapshotId, hashes) &&
    !(shape !== undefined ? shape.lineCount !== hashes.length : meta.lineCount > hashes.length)
      ? provenBinding
      : undefined;
  const binding =
    proven ?? denseMirrorBinding(store, path, hashes, write.snapshotHash, shape, meta.lineCount);
  if (binding !== null) {
    const alreadyBound =
      meta.mode === "dense" &&
      meta.snapshotId === binding.snapshotId &&
      meta.snapshotHash === binding.snapshotHash;
    if (alreadyBound) return invalidated;
    const oldDenseDisplaced =
      meta.mode === "dense" && meta.snapshotId !== null
        ? servedStmts(store.db).snapshotDisplacedAnchors(meta.snapshotId, new Set(hashes))
        : undefined;
    // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — `oldDenseDisplaced === null` means corrupt/detached old lineage: retire nothing (never feed garbage into the retired set) and let the binding overwrite below replace the corrupt mirror; leases are not dropped here.
    upsertMirrorDense(
      store,
      sessionKey,
      path,
      binding.snapshotId,
      binding.snapshotHash,
      dedupServedAnchors(hashes),
    );
    if (oldDenseDisplaced !== undefined && oldDenseDisplaced !== null) {
      if (oldDenseDisplaced.length > 0)
        addRetiredAnchors(store, sessionKey, path, oldDenseDisplaced);
    } else if (meta.mode !== "dense") {
      const disp = displacedHashes(materializedBefore(), hashes);
      if (disp.size > 0) addRetiredAnchors(store, sessionKey, path, disp);
    }
    return invalidated;
  }
  const before = materializedBefore();
  const updated = patchServedDenseHashes(before, hashes, shape);
  const isNoOp = before.length === updated.length && before.every((v, i) => v === updated[i]);
  if (!isNoOp) {
    upsertMirrorSpans(store, sessionKey, path, updated);
    const disp = displacedHashes(before, updated);
    if (disp.size > 0) addRetiredAnchors(store, sessionKey, path, disp);
  }
  return invalidated;
}

/** The single writer for a serve observation: the served mirror, then the lease grant. */
function writeServeRecord(
  store: HashStore,
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  contentHash: string | undefined,
  shape?: TruncatedServeShape,
  options?: { mirrorOnly?: boolean },
): void {
  let mirrorInvalidated = false;
  try {
    withStore(() => {
      mirrorInvalidated = writeServeMirrorInner(
        store,
        sessionKey,
        path,
        { rows, ...(contentHash !== undefined ? { contentHash } : {}) },
        shape,
      );
    });
  } catch (error) {
    reportDiagnostic(
      "served-session",
      `Failed to record ${shape ? "truncated " : ""}served rows:`,
      error,
    );
    throw error;
  }
  // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — mirrorOnly: the caller's materialization transaction already granted (sparsely) the leases; `contentHash` here is only the mirror-binding hash, and re-granting the full dense rows would duplicate that work in a second transaction and can activate leases materialization never granted. Exception: when the mirror read dropped corrupt state (deleting those leases), the grant runs again to restore them.
  if (options?.mirrorOnly !== true || mirrorInvalidated) {
    grantLeasesForRows(store, sessionKey, path, rows, contentHash);
  }
}

function recordServesInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  contentHash?: string,
  mirrorOnly?: boolean,
): void {
  if (rows.length === 0) return;
  writeServeRecord(
    store,
    sessionKey,
    path,
    rows,
    contentHash,
    undefined,
    mirrorOnly === true ? { mirrorOnly: true } : undefined,
  );
}

function recordServesTruncatedInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  lineCount: number,
  clearFrom?: number,
  contentHash?: string,
  mirrorOnly?: boolean,
): void {
  if (rows.length === 0) return;
  writeServeRecord(
    store,
    sessionKey,
    path,
    rows,
    contentHash,
    {
      lineCount,
      ...(clearFrom !== undefined ? { clearFrom } : {}),
    },
    mirrorOnly === true ? { mirrorOnly: true } : undefined,
  );
}

/**
 * Best-effort wrapper for callers that grant leases outside a transaction of their own: a missed
 * lease degrades to the fail-closed path the next edit would take anyway.
 */
function grantLeasesForRows(
  store: HashStore,
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  contentHash?: string,
): void {
  if (!contentHash) return;
  try {
    if (inTransaction(store.db)) {
      grantLeasesInTransaction(store.db, sessionKey, path, rows, contentHash);
    } else {
      withBusyRetry(() => {
        store.db.exec("BEGIN IMMEDIATE");
        try {
          grantLeasesInTransaction(store.db, sessionKey, path, rows, contentHash);
          store.db.exec("COMMIT");
        } catch (error) {
          try {
            store.db.exec("ROLLBACK");
          } catch (rollbackError) {
            reportDiagnostic("served-session", "Failed to rollback lease grant:", rollbackError);
          }
          throw error;
        }
      });
    }
  } catch (error) {
    reportDiagnostic("served-session", "Failed to grant served leases:", error);
  }
}

/**
 * Atomically upserts a lease per served anchor (spec §3.1.2). The leased `line_id` is never invented here: it is read from the
 * committed snapshot whose content was actually served, so the edit path can resolve the anchor's identity later. Anchors without
 * committed lineage (e.g. a preview that persisted nothing, or content whose snapshot write failed) grant no lease and stay fail-closed.
 *
 * `contentHash` names that served snapshot and MUST be supplied by every caller that knows the served content (`recordEpoch` full
 * reads, `recordDiff`, `recordServeFeedback`, `recordTruncated`, `recordLeases`). There is deliberately NO fallback to the newest
 * materialization: after content reverts, a re-serve would bind anchors both snapshots share to the OTHER version's `line_id` — the
 * silent-miswrite class §3.1.2 exists to prevent — so an unknown hash grants nothing and the next edit fails closed.
 * In-transaction half: it runs on the caller's already-open `BEGIN IMMEDIATE` and deliberately propagates instead of swallowing, so
 * a failed re-serve rolls back the adoption and retirement it shares a transaction with (the undo restore is one transaction).
 */
interface GrantLiveSource {
  readonly liveCount: number;
  /** 1-based line numbers to decode, or null to decode the whole bound lineage. */
  readonly lineNumbers: readonly number[] | null;
  visit(visitLive: (position: number, hash: string) => void): void;
}

function grantLeasesCore(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  contentHash: string,
  options: {
    refreshRemaining?: boolean;
    validatedLineage?: ValidatedSnapshotLineage | null;
    resolvedLineageRanges?: readonly ResolvedLineageRange[];
  },
  live: GrantLiveSource,
): "refresh" | "upsert" | "none" {
  const refreshRemaining = options.refreshRemaining === true;
  if (live.liveCount === 0 && !refreshRemaining) return "none";
  const stmts = servedStmts(db);
  const snapshot = stmts.snapshotByHash(path, contentHash);
  if (!snapshot) return "none";
  const validatedOption = options.validatedLineage;
  let boundLineage: ValidatedSnapshotLineage | undefined;
  if (validatedOption !== undefined) {
    if (
      validatedOption === null ||
      !validatedSnapshotLineageMatches(
        validatedOption,
        snapshot.snapshot_id,
        snapshot.snapshot_hash,
      )
    ) {
      return "none";
    }
    boundLineage = validatedOption;
  }
  const now = Date.now();
  let strategy: "refresh" | "upsert" | "none" = "none";
  if (live.liveCount > 0) {
    // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md
    const lineNumbers = live.lineNumbers;
    const grants = new Map<string, LeaseGrant>();
    if (lineNumbers === null) {
      const lastByAnchor = new Map<string, { lineId: number; canonHash: number }>();
      if (boundLineage !== undefined) {
        visitValidatedSnapshotLineage(boundLineage, (_index, lineId, canonHash, anchor) => {
          lastByAnchor.set(anchor, { lineId, canonHash });
        });
      } else {
        stmts.streamLineageAnchors(snapshot.snapshot_id, (anchor, lineId, canonHash) => {
          lastByAnchor.set(anchor, { lineId, canonHash });
        });
      }
      live.visit((position, hash) => {
        const lineage = lastByAnchor.get(hash);
        if (!lineage) return;
        grants.set(hash, {
          anchor: hash,
          lineId: lineage.lineId,
          canonHash: String(lineage.canonHash),
          lineNumber: position + 1,
        });
      });
    } else {
      const entries =
        boundLineage !== undefined
          ? decodeSnapshotLineageLinesIn(boundLineage, lineNumbers).map((row) => ({
              anchor: row.anchor,
              line_id: row.lineId,
              canon_hash: String(row.canonHash),
            }))
          : stmts.lineageForLines(snapshot.snapshot_id, lineNumbers, options.resolvedLineageRanges);
      const byAnchor = new Map(entries.map((entry) => [entry.anchor, entry]));
      live.visit((position, hash) => {
        const lineage = byAnchor.get(hash);
        if (!lineage) return;
        grants.set(hash, {
          anchor: hash,
          lineId: lineage.line_id,
          canonHash: lineage.canon_hash,
          lineNumber: position + 1,
        });
      });
    }
    const refreshed = stmts.leaseUpsertMany(sessionKey, path, snapshot.snapshot_hash, now, [
      ...grants.values(),
    ]);
    strategy = refreshed ? "refresh" : "upsert";
  }
  if (refreshRemaining) {
    stmts.leaseRefreshSnapshotHash(sessionKey, path, snapshot.snapshot_hash, now);
    strategy = strategy === "none" ? "refresh" : strategy;
  }
  return strategy;
}

export function grantLeasesInTransaction(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  rows: ReadonlyArray<{ position: number; hash: string | null }>,
  contentHash: string,
  options?: {
    refreshRemaining?: boolean;
    validatedLineage?: ValidatedSnapshotLineage | null;
    resolvedLineageRanges?: readonly ResolvedLineageRange[];
  },
): "refresh" | "upsert" | "none" {
  const live = rows.filter((row) => row.hash !== null);
  return grantLeasesCore(db, sessionKey, path, contentHash, options ?? {}, {
    liveCount: live.length,
    lineNumbers: live.length <= GRANT_PAGE_MAX ? live.map((row) => row.position + 1) : null,
    visit: (visitLive) => {
      for (const row of live) visitLive(row.position, row.hash!);
    },
  });
}

/**
 * SAFETY: the dense twin of `grantLeasesInTransaction` (#455): every hash is live at its index,
 * so the grant iterates the hashes directly — no per-line row objects are materialized.
 */
export function grantDenseLeasesInTransaction(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  hashes: readonly string[],
  contentHash: string,
  options?: {
    refreshRemaining?: boolean;
    validatedLineage?: ValidatedSnapshotLineage | null;
    resolvedLineageRanges?: readonly ResolvedLineageRange[];
  },
): "refresh" | "upsert" | "none" {
  return grantLeasesCore(db, sessionKey, path, contentHash, options ?? {}, {
    liveCount: hashes.length,
    lineNumbers: hashes.length <= GRANT_PAGE_MAX ? hashes.map((_, index) => index + 1) : null,
    visit: (visitLive) => {
      for (let index = 0; index < hashes.length; index++) visitLive(index, hashes[index]!);
    },
  });
}

/**
 * Authoritative writer for `retired_at` (spec §3.1.3). Called with the snapshot id that was just
 * materialized: any active lease on the path whose `line_id` is absent from that lineage is
 * retired. Runs inside the caller's `BEGIN IMMEDIATE` transaction.
 */
export function retireAbsentLeases(
  db: DatabaseSync,
  filePath: string,
  snapshotId: number,
  now: number = Date.now(),
  validatedLineage?: ValidatedSnapshotLineage | null,
): void {
  servedStmts(db).leaseRetireAbsent(now, filePath, snapshotId, validatedLineage);
}

export function retireAbsentLeasesInRange(
  db: DatabaseSync,
  filePath: string,
  snapshotHash: string,
  now: number,
  rangeBytesList: readonly Uint8Array[],
  resolveFullLineageBytes?: () => Uint8Array | null,
): void {
  servedStmts(db).leaseRetireAbsentInRange(
    now,
    filePath,
    snapshotHash,
    rangeBytesList,
    resolveFullLineageBytes,
  );
}

/** One validated outline fold range, or `undefined` when the stored row is not one. */
function asOutlineFoldRange(item: unknown): OutlineFoldRange | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const { startLine, endLine } = item as { startLine?: unknown; endLine?: unknown };
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return undefined;
  const start = startLine as number;
  const end = endLine as number;
  if (start < 1 || end < start) return undefined;
  return { startLine: start, endLine: end };
}

/**
 * Outline fold ranges hiding unserved lines for this (session, path) (tranche 3 fold-gate).
 * A missing row, a NULL column, or unparsable JSON reads as no folds, so the span gate stays inert
 * (docs/adr/0016-outline-mode-point-anchors.md) instead of failing closed on a bookkeeping miss.
 * Runs on the caller's store with no write, so the edit-path lease source can read it synchronously
 * beside `loadLeases`.
 */
function getOutlineFoldsInner(
  store: HashStore,
  sessionKey: string,
  path: string,
): OutlineFoldRange[] {
  let raw: string | null;
  try {
    raw = servedStmts(store.db).metaGetOutlineFolds(sessionKey, path)?.outline_folds ?? null;
  } catch {
    return [];
  }
  if (typeof raw !== "string" || raw.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const folds: OutlineFoldRange[] = [];
  for (const item of parsed) {
    const fold = asOutlineFoldRange(item);
    if (fold !== undefined) folds.push(fold);
  }
  return folds;
}

/**
 * Records this outline read's fold ranges, replacing the previous ones. An empty array clears the
 * record (stored as NULL), so an outline that serves no folds leaves no stale refusal behind.
 * The upsert names only `outline_folds`, never the drift-notice `reported` column.
 */
function setOutlineFoldsInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  folds: readonly OutlineFoldRange[],
): void {
  const valid: OutlineFoldRange[] = [];
  for (const item of folds) {
    const fold = asOutlineFoldRange(item);
    if (fold !== undefined) valid.push(fold);
  }
  const value = valid.length > 0 ? JSON.stringify(valid) : null;
  withStore(() => {
    servedStmts(store.db).metaUpsertOutlineFolds(sessionKey, path, value, Date.now());
  });
}

/** Outline fold ranges for (session, path) — the edit-path lease source reads them synchronously. */
export function loadOutlineFolds(
  store: HashStore,
  sessionKey: string,
  path: string,
): OutlineFoldRange[] {
  return getOutlineFoldsInner(store, sessionKey, path);
}

/**
 * The in-transaction half of the serve-record write (CAND-3): the served mirror — optionally in
 * its truncated-serve shape — plus any explicitly displaced anchors added to the legacy retired
 * set, written on the caller's already-open `BEGIN IMMEDIATE` via the shared
 * `writeServeMirrorInner`. The two things the materialization owns stay outside: no `withStore`
 * (the caller opened the transaction) and no lease grant (the grant step binds the same rows to
 * the snapshot this transaction commits). A failure propagates, so leases and the served mirror
 * commit or roll back as one unit — the torn states (lease-without-mirror, mirror-without-lease)
 * become structurally unreachable on the post-write commit.
 */
export function recordServedMirrorInTransaction(
  db: DatabaseSync,
  sessionKey: string,
  path: string,
  write: ServedMirrorWrite,
  options?: {
    /** Truncated-serve mirror shape: clamp to `lineCount`, clear from `clearFrom`. */
    shape?: { lineCount: number; clearFrom?: number };
    /** Anchors added to the legacy retired set in this transaction (undo's displaced cleanup). */
    retireAnchors?: readonly string[];
    /** Binding already proven by the materialization transaction (fresh insert or adopt-verified). */
    provenBinding?: { snapshotId: number; snapshotHash: string; lineCount: number };
  },
): void {
  const store: HashStore = { db, engine: "node:sqlite" };
  const count = write.rows !== undefined ? write.rows.length : write.denseHashes.length;
  if (count > 0) {
    writeServeMirrorInner(store, sessionKey, path, write, options?.shape, options?.provenBinding);
  }
  // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — retired anchors apply AFTER the mirror write, so a fail-closed drop inside the write (which deletes the meta row) can never wipe them; `addRetiredAnchors` re-creates the meta row in this transaction.
  if (options?.retireAnchors && options.retireAnchors.length > 0) {
    addRetiredAnchors(store, sessionKey, path, options.retireAnchors);
  }
}

function getReportedInner(store: HashStore, sessionKey: string, path: string): Set<string> {
  const row = servedStmts(store.db).metaGetReported(sessionKey, path);
  if (!row) return new Set();
  const raw = row.reported;
  if (typeof raw !== "string" || raw.length === 0) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((h): h is string => typeof h === "string" && HASH_RE.test(h)));
  } catch {
    return new Set();
  }
}

function addReportedInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  hashes: string[],
): void {
  const valid = hashes.filter((hash) => HASH_RE.test(hash));
  if (valid.length === 0) return;
  withStore(() => {
    const current = getReportedInner(store, sessionKey, path);
    for (const hash of valid) current.add(hash);
    servedStmts(store.db).metaUpsertReported(
      sessionKey,
      path,
      JSON.stringify([...current]),
      Date.now(),
    );
  });
}

function clearReportedInner(store: HashStore, sessionKey: string, path: string): void {
  withStore(() => {
    servedStmts(store.db).metaClearReported(sessionKey, path);
  });
}

/**
 * Canon digests parallel to the served mirror (#151): each position takes the `canon_hash` of the
 * lease held for the anchor it names. A position with no anchor or no lease reads `null` — absence of
 * evidence, never a shape refusal. This is the only canon-evidence source; nothing is persisted.
 */
function getCanonDigestsInner(
  store: HashStore,
  sessionKey: string,
  path: string,
): (string | null)[] {
  const served = readServedMirror(store, sessionKey, path);
  if (served.length === 0) return [];
  const byAnchor = new Map<string, string>();
  for (const lease of servedStmts(store.db).leaseCanonHashes(sessionKey, path)) {
    byAnchor.set(lease.anchor, lease.canon_hash);
  }
  if (byAnchor.size === 0) return [];
  return served.map((anchor) => (anchor === null ? null : (byAnchor.get(anchor) ?? null)));
}

function getBlockedHashesInner(store: HashStore, sessionKey: string, path: string): Set<string> {
  const row = servedStmts(store.db).metaGetBlocked(sessionKey, path);
  if (!row || row.blocked_hashes === null) return new Set();
  try {
    const parsed = JSON.parse(row.blocked_hashes) as unknown;
    if (!isValidHashList(parsed)) throw new TypeError("invalid retired");
    return new Set(parsed);
  } catch {
    dropServedState(store, sessionKey, path);
    return new Set();
  }
}

function getEpochIdInner(store: HashStore, sessionKey: string, path: string): string | undefined {
  const row = servedStmts(store.db).metaGetEpoch(sessionKey, path);
  if (!row || row.epoch_id === null) return undefined;
  return row.epoch_id;
}

function addRetiredAnchors(
  store: HashStore,
  sessionKey: string,
  path: string,
  hashes: Iterable<string>,
): void {
  const additions = [...hashes];
  if (additions.length === 0) return;
  const retired = getBlockedHashesInner(store, sessionKey, path);
  for (const hash of additions) {
    if (!HASH_RE.test(hash)) throw new TypeError(`Invalid retired hash: ${hash}`);
    retired.add(hash);
  }
  servedStmts(store.db).metaUpsertBlocked(
    sessionKey,
    path,
    JSON.stringify([...retired]),
    Date.now(),
  );
}

function displacedHashes(
  current: readonly (string | null)[],
  updated: readonly (string | null)[],
): Set<string> {
  const displaced = new Set<string>();
  for (let i = 0; i < current.length; i++) {
    const hash = current[i];
    if (hash !== null && hash !== undefined) displaced.add(hash);
  }
  if (displaced.size === 0) return displaced;
  for (let i = 0; i < updated.length; i++) {
    const hash = updated[i];
    if (hash !== null && hash !== undefined) displaced.delete(hash);
    if (displaced.size === 0) break;
  }
  return displaced;
}

async function retireAnchorsInner(
  store: HashStore,
  sessionKey: string,
  path: string,
  hashes: Iterable<string>,
): Promise<void> {
  const additions = [...hashes];
  if (additions.length === 0) return;
  withStore(() => {
    addRetiredAnchors(store, sessionKey, path, additions);
  });
  for (const anchor of additions) retireAnchorLine(sessionKey, path, anchor);
}

export function planServeRecording(input: {
  resultLineCount?: number;
  firstChangedLine?: number;
}): { mode: "plain" } | { mode: "truncated"; lineCount: number; clearFrom: number } {
  if (typeof input.resultLineCount !== "number") return { mode: "plain" };
  return {
    mode: "truncated",
    lineCount: input.resultLineCount,
    clearFrom: input.firstChangedLine !== undefined ? input.firstChangedLine - 1 : 0,
  };
}

export function createSessionHandle(
  sessionKey: string,
  path: string,
  storeOverride?: HashStore,
): import("./types.js").SessionHandle {
  async function resolveStore(): Promise<HashStore> {
    if (storeOverride) return storeOverride;
    return loadHashStore();
  }

  return {
    path,
    sessionKey,
    async load(): Promise<(string | null)[]> {
      const store = await resolveStore();
      return getServedInner(store, sessionKey, path);
    },
    async loadCanonDigests(): Promise<(string | null)[]> {
      const store = await resolveStore();
      return getCanonDigestsInner(store, sessionKey, path);
    },
    async loadEpochId(): Promise<string | undefined> {
      const store = await resolveStore();
      return getEpochIdInner(store, sessionKey, path);
    },
    async loadBlockedHashes(): Promise<Set<string>> {
      const store = await resolveStore();
      return getBlockedHashesInner(store, sessionKey, path);
    },
    async retire(hashes: Iterable<string>): Promise<void> {
      const store = await resolveStore();
      await retireAnchorsInner(store, sessionKey, path, hashes);
    },
    async record(rows: ServedEntry[]): Promise<void> {
      if (rows.length === 0) return;
      const store = await resolveStore();
      recordServesInner(store, sessionKey, path, rows);
    },
    async recordTruncated(
      rows: ServedEntry[],
      lineCount: number,
      clearFrom?: number,
      contentHash?: string,
    ): Promise<void> {
      if (rows.length === 0) return;
      const store = await resolveStore();
      recordServesTruncatedInner(store, sessionKey, path, rows, lineCount, clearFrom, contentHash);
    },
    async recordDiff(
      servedRows: ServedRow[],
      opts: {
        contentHash?: string;
        resultLineCount?: number;
        firstChangedLine?: number;
        lastChangedLine?: number;
        mirrorOnly?: boolean;
      },
    ): Promise<void> {
      if (servedRows.length === 0) return;
      const store = await resolveStore();
      const plan = planServeRecording(opts);
      if (plan.mode === "plain") {
        recordServesInner(store, sessionKey, path, servedRows, opts.contentHash, opts.mirrorOnly);
        return;
      }
      recordServesTruncatedInner(
        store,
        sessionKey,
        path,
        servedRows,
        plan.lineCount,
        plan.clearFrom,
        opts.contentHash,
        opts.mirrorOnly,
      );
    },
    async recordServeFeedback(
      rows: ServedRow[],
      policy: ServeRecordPolicy,
      lineCount?: number,
      contentHash?: string,
    ): Promise<void> {
      if (policy !== "live") return;
      const store = await resolveStore();
      if (lineCount === undefined) {
        recordServesInner(store, sessionKey, path, rows, contentHash);
        return;
      }
      recordServesTruncatedInner(store, sessionKey, path, rows, lineCount, undefined, contentHash);
    },
    async recordEpoch(input: {
      rows: ServedEntry[];
      lineCount?: number;
      fullReadHashes?: readonly string[];
      snapshotId?: string;
      contentHash?: string;
      isFullRead?: boolean;
      blockedHashes?: Iterable<string>;
      mirrorOnly?: boolean;
    }): Promise<void> {
      if (input.rows.length === 0 && !input.fullReadHashes) return;
      const store = await resolveStore();
      const isFullRead =
        input.isFullRead ??
        (input.fullReadHashes !== undefined &&
          input.rows.length === input.fullReadHashes.length &&
          input.rows.every(
            (row, index) => row.position === index && row.hash === input.fullReadHashes![index],
          ));
      let bindingInvalidated = false;
      withStore(() => {
        const beforeRow = readMirrorRow(store, sessionKey, path);
        bindingInvalidated = beforeRow.invalidated === true;
        const current = beforeRow.values;
        const truncates = input.lineCount !== undefined && current.length > input.lineCount;
        const rowsNoOp =
          !truncates &&
          input.rows.every(
            (row) =>
              row.position >= 0 &&
              row.position < current.length &&
              current[row.position] === row.hash,
          );
        let updated: readonly (string | null)[] = current;
        let changed = false;
        if (!rowsNoOp) {
          const next = [...current];
          if (input.rows.length > 0) {
            if (truncates) next.length = input.lineCount!;
            updated = patchServed(next, input.rows);
          } else if (truncates) {
            next.length = input.lineCount!;
            updated = next;
          }
          changed = current.length !== updated.length || current.some((v, i) => v !== updated[i]);
        }
        // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — an unchanged mirror is never rewritten or downgraded: a dense mirror survives ANY read mode (full, partial, windowed) intact; only a changed mirror re-materializes (spans, or dense when it exactly binds `contentHash`), and an unchanged non-dense mirror upgrades only to a dense binding that actually matches.
        if (changed) {
          if (!(updated.length === 0 && input.rows.length === 0)) {
            upsertMirrorValues(store, sessionKey, path, updated, input.contentHash);
          }
        } else if (beforeRow.mode === "dense") {
          const upgraded =
            input.contentHash !== undefined &&
            beforeRow.snapshotHash !== input.contentHash &&
            bindDenseMirrorIfMatches(store, sessionKey, path, updated, input.contentHash);
          if (!upgraded) {
            const now = Date.now();
            if (beforeRow.updatedAt < now - DENSE_MIRROR_REFRESH_MS) {
              servedStmts(store.db).metaRefreshMirrorUpdatedAt(
                sessionKey,
                path,
                now,
                now - DENSE_MIRROR_REFRESH_MS,
              );
            }
          }
        } else {
          // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — an unchanged spans/legacy mirror gets the same guarded TTL refresh as dense (one `updated_at`-only UPDATE, aged rows only; a fresh mirror stays a zero-write read), so the prune cannot clear an actively-served non-dense mirror. A successful dense upgrade already re-stamps via its upsert.
          const upgraded =
            input.contentHash !== undefined &&
            bindDenseMirrorIfMatches(store, sessionKey, path, updated, input.contentHash);
          if (!upgraded) {
            const now = Date.now();
            if (beforeRow.updatedAt < now - DENSE_MIRROR_REFRESH_MS) {
              servedStmts(store.db).metaRefreshMirrorUpdatedAt(
                sessionKey,
                path,
                now,
                now - DENSE_MIRROR_REFRESH_MS,
              );
            }
          }
        }
        if (isFullRead) {
          const stmts = servedStmts(store.db);
          if (stmts.metaGetBlocked(sessionKey, path)?.blocked_hashes != null) {
            stmts.metaClearBlocked(sessionKey, path);
          }
          if (
            input.snapshotId &&
            stmts.metaGetEpoch(sessionKey, path)?.epoch_id !== input.snapshotId
          ) {
            stmts.metaUpsertEpoch(sessionKey, path, input.snapshotId, Date.now());
          }
        } else if (changed) {
          const disp = displacedHashes(current, updated);
          if (disp.size > 0) addRetiredAnchors(store, sessionKey, path, disp);
        }
        if (input.blockedHashes !== undefined) {
          addRetiredAnchors(store, sessionKey, path, input.blockedHashes);
        }
      });
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — `contentHash` binds the mirror above; the lease grant is separate and skipped when the read pipeline's materialization already granted (mirrorOnly), unless the mirror read dropped corrupt state and deleted those leases.
      if (input.rows.length > 0 && (input.mirrorOnly !== true || bindingInvalidated))
        grantLeasesForRows(store, sessionKey, path, input.rows, input.contentHash);
    },
    async recordLeases(rows: ServedEntry[], contentHash: string): Promise<void> {
      if (rows.length === 0) return;
      const store = await resolveStore();
      grantLeasesForRows(store, sessionKey, path, rows, contentHash);
    },
    async clearDrift(): Promise<void> {
      const store = await resolveStore();
      clearReportedInner(store, sessionKey, path);
    },
    async driftReported(): Promise<Set<string>> {
      const store = await resolveStore();
      return getReportedInner(store, sessionKey, path);
    },
    async markDriftReported(hashes: string[]): Promise<void> {
      const store = await resolveStore();
      addReportedInner(store, sessionKey, path, hashes);
    },
    async loadOutlineFolds(): Promise<readonly OutlineFoldRange[]> {
      const store = await resolveStore();
      return getOutlineFoldsInner(store, sessionKey, path);
    },
    async recordOutlineFolds(folds: readonly OutlineFoldRange[]): Promise<void> {
      const store = await resolveStore();
      setOutlineFoldsInner(store, sessionKey, path, folds);
    },
  };
}

export function sessionFromContext(
  ctx: { sessionManager?: { getSessionId(): string } },
  path: string,
): import("./types.js").SessionHandle {
  return createSessionHandle(sessionKeyFor(ctx), path);
}

export async function wipeSession(sessionKey: string): Promise<void> {
  const store = await loadHashStore();
  wipeServed(store, sessionKey);
}

export async function loadBlockedHashes(sessionKey: string, path: string): Promise<Set<string>> {
  const store = await loadHashStore();
  return getBlockedHashesInner(store, sessionKey, path);
}

export async function loadCanonDigests(
  sessionKey: string,
  path: string,
): Promise<(string | null)[]> {
  const store = await loadHashStore();
  return getCanonDigestsInner(store, sessionKey, path);
}

export async function loadEpochId(sessionKey: string, path: string): Promise<string | undefined> {
  const store = await loadHashStore();
  return getEpochIdInner(store, sessionKey, path);
}

export function deleteServedByPath(store: HashStore, path: string): void {
  const stmts = servedStmts(store.db);
  stmts.metaDeletePath(path);
  stmts.leaseDeletePath(path);
}

/** Leases for one (session, path), ordered by served line. */
export function loadLeases(store: HashStore, sessionKey: string, path: string): ServedLease[] {
  return servedStmts(store.db).leaseList(sessionKey, path);
}

/** The lease for one served anchor, if this session holds one. */
export function loadLease(
  store: HashStore,
  sessionKey: string,
  path: string,
  anchor: string,
): ServedLease | undefined {
  return servedStmts(store.db).leaseGet(sessionKey, path, anchor);
}

/**
 * Every anchor's home files for this session in one query, each anchor's paths DISTINCT and ascending
 * like the former per-anchor lookup, so a turn-local lease source can cache the map and filter the edited
 * path per call without a per-anchor query.
 */
export function loadAnchorHomesForSession(
  store: HashStore,
  sessionKey: string,
): Map<string, string[]> {
  const homes = new Map<string, string[]>();
  for (const row of servedStmts(store.db).leaseHomesBySession(sessionKey)) {
    const list = homes.get(row.anchor);
    if (list === undefined) homes.set(row.anchor, [row.file_path]);
    else list.push(row.file_path);
  }
  return homes;
}

export function getServed(store: HashStore, sessionKey: string, path: string): (string | null)[] {
  return getServedInner(store, sessionKey, path);
}

export function upsertServed(
  store: HashStore,
  sessionKey: string,
  path: string,
  entries: Array<{ position: number; hash: string | null }>,
): void {
  upsertServedInner(store, sessionKey, path, entries);
}

export function getReported(store: HashStore, sessionKey: string, path: string): Set<string> {
  return getReportedInner(store, sessionKey, path);
}

export function addReported(
  store: HashStore,
  sessionKey: string,
  path: string,
  hashes: string[],
): void {
  addReportedInner(store, sessionKey, path, hashes);
}

export function clearReported(store: HashStore, sessionKey: string, path: string): void {
  clearReportedInner(store, sessionKey, path);
}

export function deleteServed(store: HashStore, sessionKey: string, path: string): void {
  dropServedState(store, sessionKey, path);
}

export function wipeServed(store: HashStore, sessionKey: string): void {
  const stmts = servedStmts(store.db);
  stmts.metaWipe(sessionKey);
  stmts.leaseWipe(sessionKey);
  clearSession(sessionKey);
}

export function recordServes(
  store: HashStore,
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
): void {
  recordServesInner(store, sessionKey, path, rows);
}

export function recordServesTruncated(
  store: HashStore,
  sessionKey: string,
  path: string,
  rows: ServedEntry[],
  lineCount: number,
  clearFrom?: number,
  contentHash?: string,
): void {
  recordServesTruncatedInner(store, sessionKey, path, rows, lineCount, clearFrom, contentHash);
}
