import { stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import {
  contentChecksum,
  verifiedSnapshotChecksum,
  type SnapshotChecksumHolder,
} from "../hashline/hasher.js";
import { isValidHashList } from "../hashline/alphabet.js";
import {
  CANON_VERSION,
  ANCHOR_GENERATION,
  fillLineDigests,
  brandedLineDigestsOf,
  lineDigestsU32,
} from "../hashline/hash-identity.js";
import {
  decodeSnapshotLineage,
  decodeSnapshotLineageAnchors,
  decodeSnapshotLineageIds,
  decodeSnapshotLineageRange,
  encodeAndBindCheckedSnapshotLineageColumns,
  prepareSnapshotLineage,
  snapshotLineageAnchorsMatch,
  resolveSnapshotLineageBytes,
  resolveSnapshotLineageRangeBytes,
  persistLineageChunks,
  clearValidatedLineageChunkCache,
  chunkHashKeysOfManifest,
  SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  snapshotLineageAnchorWords,
  makeLoadedSnapshotViewFromRow,
  rowBoundLoadedViewMeta,
  type LoadedSnapshotView,
  type ValidatedSnapshotLineage,
} from "../snapshot-lineage.js";
import type { LineTable } from "../hashline/line-table.js";
import type { HashSnapshotUpsertOptions } from "./snapshot-io.js";
import {
  epochKey,
  isCurrentRawAnchorGeneration,
  isCurrentSnapshotEpoch,
  parseEpoch,
} from "./epoch.js";
import { DomainError } from "../domain-errors.js";
import { splitLines } from "../utils.js";
import { walkLines } from "../file-content/line-walker.js";
import { loadHashStore, onStoreOpen, ensureSnapshotTables, type HashStore } from "../hash-store.js";
import { withStore, withBusyRetry, getCached } from "../store-kernel/index.js";
import { deleteUndoForPath } from "../undo-store.js";
import {
  deleteServedByPath,
  grantLeasesInTransaction,
  grantDenseLeasesInTransaction,
  recordServedMirrorInTransaction,
  retireAbsentLeases,
  retireAbsentLeasesInRange,
  type ResolvedLineageRange,
} from "../served-session/session.js";
import { pairLineage, type LineageLine } from "../hashline/patience-pairing.js";
import { vacuumSnapshots } from "./vacuum.js";
import type { VacuumResult } from "./vacuum.js";

export { isCurrentRawAnchorGeneration, isCurrentSnapshotEpoch, parseEpoch } from "./epoch.js";
export { vacuumSnapshots };
export { snapshotIOFor } from "./snapshot-io.js";
export type { HashSnapshotIO, HashSnapshotUpsertOptions } from "./snapshot-io.js";
export type { SnapshotLineageLine } from "./snapshot-io.js";
export type { LoadedSnapshotView } from "../snapshot-lineage.js";
export { rowBoundLoadedViewMeta } from "../snapshot-lineage.js";
export type { VacuumResult };
export {
  VACUUM_GLOBAL_BUDGET_BYTES,
  VACUUM_SOFT_OVERFLOW_BYTES,
  VACUUM_PER_PATH_BUDGET_BYTES,
  VACUUM_MAX_SNAPSHOTS_PER_PATH,
  VACUUM_MIN_SNAPSHOTS_PER_PATH,
  VACUUM_LINEAGE_BYTES_PER_LINE,
  VACUUM_RETIRED_PIN_MS,
} from "./vacuum.js";
import { reportDiagnostic, reportWarning } from "../diagnostics.js";

interface SnapshotRef {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
  anchor_generation: number;
  lineage: Uint8Array | null;
  lineage_mode: string | null;
}

interface SnapshotLineageRow {
  snapshot_id: number;
  snapshot_hash: string;
  lineage: Uint8Array | null;
  lineage_mode: string | null;
  line_count: number;
}

/** The row a stat-identity adoption names: the committed snapshot for one file version (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md). */
interface StatSnapshotRef {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
  anchor_generation: number;
}

interface SnapshotStmts {
  findSnapshot: (path: string, snapshotHash: string) => SnapshotRef | undefined;
  /** Metadata-only twin of `findSnapshot` (#453): selects no lineage BLOB, so a clean cache hit can skip the copy. */
  findSnapshotMeta: (
    path: string,
    snapshotHash: string,
  ) =>
    | { snapshot_id: number; snapshot_hash: string; line_count: number; anchor_generation: number }
    | undefined;
  findSnapshotByStat: (path: string, statKey: string) => StatSnapshotRef | undefined;
  lineageRow: (snapshotId: number) => SnapshotLineageRow | undefined;
  lineageAnchors: (snapshotId: number) => { anchor: string }[];
  /** The lineage rows of a half-open 1-based line-number range, in line order (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md page read). */
  lineageRange: (
    snapshotId: number,
    fromLine: number,
    toLine: number,
  ) => { line_number: number; anchor: string; canon_hash: number }[];
  setSnapshotStatKey: (snapshotId: number, statKey: string) => void;
  latestSnapshot: (path: string) => { snapshot_id: number; lineage: Uint8Array } | undefined;
  /** Newest committed row's raw lineage payload + mode (#456 predecessor for chunk diffing). */
  latestLineageMeta: (path: string) =>
    | {
        snapshot_id: number;
        lineage: Uint8Array | null;
        lineage_mode: string | null;
        line_count: number;
      }
    | undefined;
  lineageLineIds: (snapshotId: number) => {
    line_number: number;
    line_id: number;
  }[];
  lineagePairing: (snapshotId: number) => {
    line_number: number;
    line_id: number;
    canon_hash: number;
    raw_hash: number | null;
  }[];
  lineageEntries: (snapshotId: number) => {
    line_number: number;
    line_id: number;
    canon_hash: number;
    anchor: string;
    raw_hash: number | null;
  }[];
  allPaths: () => { path: string }[];
  countSnapshots: (path: string) => number;
  countLeases: (path: string) => number;
  countActiveLeases: (path: string) => number;
  deleteCounter: (path: string) => void;
  deleteSnapshot: (snapshotId: number) => void;
  deleteByPath: (path: string) => void;
  allocateLineIds: (path: string, count: number) => number;
  insertSnapshot: (
    path: string,
    snapshotHash: string,
    lineCount: number,
    createdAt: number,
    statKey: string | undefined,
    lineage: Uint8Array,
  ) => number | undefined;
}

const stmtsCache = new WeakMap<DatabaseSync, SnapshotStmts>();

function snapshotStmts(db: DatabaseSync): SnapshotStmts {
  return getCached(db, stmtsCache, buildStmts);
}

function buildStmts(db: DatabaseSync): SnapshotStmts {
  const findStmt = db.prepare(
    "SELECT snapshot_id, snapshot_hash, line_count, anchor_generation, lineage, lineage_mode FROM file_snapshots " +
      "WHERE path = ? AND snapshot_hash = ? AND committed = 1",
  );
  const findMetaStmt = db.prepare(
    "SELECT snapshot_id, snapshot_hash, line_count, anchor_generation FROM file_snapshots " +
      "WHERE path = ? AND snapshot_hash = ? AND committed = 1",
  );
  // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md
  const findStatStmt = db.prepare(
    "SELECT snapshot_id, snapshot_hash, line_count, anchor_generation FROM file_snapshots " +
      "WHERE path = ? AND stat_key = ? AND committed = 1 " +
      "ORDER BY created_at DESC, snapshot_id DESC LIMIT 1",
  );
  const setStatKeyStmt = db.prepare("UPDATE file_snapshots SET stat_key = ? WHERE snapshot_id = ?");
  const latestSnapshotStmt = db.prepare(
    "SELECT snapshot_id, line_count, lineage, lineage_mode FROM file_snapshots WHERE path = ? AND committed = 1 AND anchor_generation = ? " +
      "AND snapshot_hash LIKE ? ORDER BY created_at DESC, snapshot_id DESC LIMIT 1",
  );
  const lineageBySnapshotStmt = db.prepare(
    "SELECT snapshot_id, snapshot_hash, lineage, lineage_mode, line_count FROM file_snapshots WHERE snapshot_id = ?",
  );
  const lineageRowOf = (snapshotId: number): SnapshotLineageRow | undefined =>
    lineageBySnapshotStmt.get(snapshotId) as SnapshotLineageRow | undefined;
  const lineageOf = (snapshotId: number): Uint8Array | null => {
    const row = lineageRowOf(snapshotId);
    if (row === undefined) return null;
    return resolveSnapshotLineageBytes(db, row.lineage_mode, row.lineage, row.line_count);
  };
  const allPathsStmt = db.prepare(
    "SELECT path FROM file_snapshots UNION SELECT path FROM file_undo " +
      "UNION SELECT file_path FROM served_leases UNION SELECT file_path FROM served_session_meta " +
      "UNION SELECT path FROM line_id_counters",
  );
  const deleteSnapshotStmt = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");
  const deleteByPathStmt = db.prepare("DELETE FROM file_snapshots WHERE path = ?");
  const countSnapshotsStmt = db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?");
  const countLeasesStmt = db.prepare("SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ?");
  const countActiveLeasesStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM served_leases WHERE file_path = ? AND retired_at IS NULL",
  );
  const deleteCounterStmt = db.prepare("DELETE FROM line_id_counters WHERE path = ?");
  const allocateStmt = db.prepare(
    "INSERT INTO line_id_counters (path, next_id) VALUES (?, ? + 1) " +
      "ON CONFLICT(path) DO UPDATE SET next_id = line_id_counters.next_id + ? " +
      "RETURNING (next_id - ?) AS start_id",
  );
  const insertSnapshotStmt = db.prepare(
    "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, stat_key, lineage, lineage_mode) " +
      "VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'chunked') " +
      "ON CONFLICT(path, snapshot_hash) DO NOTHING " +
      "RETURNING snapshot_id",
  );
  const insertEmptyLineageSnapshotStmt = db.prepare(
    "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, stat_key, lineage, lineage_mode) " +
      "VALUES (?, ?, ?, ?, 1, ?, ?, zeroblob(0), 'chunked') " +
      "ON CONFLICT(path, snapshot_hash) DO NOTHING " +
      "RETURNING snapshot_id",
  );
  return {
    findSnapshot: (...params) => findStmt.get(...params) as SnapshotRef | undefined,
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly these columns.
    findSnapshotMeta: (...params) =>
      findMetaStmt.get(...params) as
        | {
            snapshot_id: number;
            snapshot_hash: string;
            line_count: number;
            anchor_generation: number;
          }
        | undefined,
    lineageAnchors: (snapshotId) => {
      const lineage = lineageOf(snapshotId);
      return lineage === null
        ? []
        : decodeSnapshotLineageAnchors(lineage).map((anchor) => ({ anchor }));
    },
    latestSnapshot: (path) => {
      const row = latestSnapshotStmt.get(path, ANCHOR_GENERATION, `${cacheKey("")}%`) as
        | {
            snapshot_id: number;
            line_count: number;
            lineage: Uint8Array | null;
            lineage_mode: string | null;
          }
        | undefined;
      if (row === undefined) return undefined;
      const lineage = resolveSnapshotLineageBytes(
        db,
        row.lineage_mode,
        row.lineage,
        row.line_count,
      );
      return lineage === null ? undefined : { snapshot_id: row.snapshot_id, lineage };
    },
    latestLineageMeta: (path) => {
      // SAFETY: `node:sqlite` returns untyped rows; the SELECT lists exactly these columns.
      return latestSnapshotStmt.get(path, ANCHOR_GENERATION, `${cacheKey("")}%`) as
        | {
            snapshot_id: number;
            lineage: Uint8Array | null;
            lineage_mode: string | null;
            line_count: number;
          }
        | undefined;
    },
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly these columns.
    findSnapshotByStat: (...params) => findStatStmt.get(...params) as StatSnapshotRef | undefined,
    lineageRow: lineageRowOf,
    lineageRange: (snapshotId, fromLine, toLine) => {
      const row = lineageRowOf(snapshotId);
      if (row === undefined) return [];
      const startIndex = Math.max(0, fromLine - 1);
      const endIndexExclusive = Math.min(row.line_count, toLine);
      const lineage = resolveSnapshotLineageRangeBytes(
        db,
        row.lineage_mode,
        row.lineage,
        row.line_count,
        startIndex,
        endIndexExclusive,
      );
      return lineage === null || lineage.byteLength === 0
        ? []
        : decodeSnapshotLineageRange(
            lineage,
            1,
            lineage.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE,
          ).map((line) => ({
            line_number: line.lineNumber + startIndex,
            anchor: line.anchor,
            canon_hash: line.canonHash,
          }));
    },
    setSnapshotStatKey: (snapshotId, statKey) => setStatKeyStmt.run(statKey, snapshotId),
    lineageLineIds: (snapshotId) => {
      const lineage = lineageOf(snapshotId);
      return lineage === null
        ? []
        : decodeSnapshotLineageIds(lineage).map((row) => ({
            line_number: row.lineNumber,
            line_id: row.lineId,
          }));
    },
    lineagePairing: (snapshotId) => {
      const lineage = lineageOf(snapshotId);
      return lineage === null
        ? []
        : decodeSnapshotLineage(lineage).map((row) => ({
            line_number: row.lineNumber,
            line_id: row.lineId,
            canon_hash: row.canonHash,
            raw_hash: row.rawHash,
          }));
    },
    lineageEntries: (snapshotId) => {
      const lineage = lineageOf(snapshotId);
      return lineage === null
        ? []
        : decodeSnapshotLineage(lineage).map((row) => ({
            line_number: row.lineNumber,
            line_id: row.lineId,
            canon_hash: row.canonHash,
            anchor: row.anchor,
            raw_hash: row.rawHash,
          }));
    },
    // SAFETY: `node:sqlite` returns untyped rows; the SELECT above lists exactly `path`.
    allPaths: () => allPathsStmt.all() as unknown as { path: string }[],
    deleteSnapshot: (snapshotId) => deleteSnapshotStmt.run(snapshotId),
    deleteByPath: (path) => deleteByPathStmt.run(path),
    countSnapshots: (path) => (countSnapshotsStmt.get(path) as { n: number }).n,
    countLeases: (path) => (countLeasesStmt.get(path) as { n: number }).n,
    countActiveLeases: (path) => (countActiveLeasesStmt.get(path) as { n: number }).n,
    deleteCounter: (path) => deleteCounterStmt.run(path),
    allocateLineIds: (path, count) => {
      const row = allocateStmt.get(path, count, count, count) as { start_id: number };
      return row.start_id;
    },
    insertSnapshot: (path, snapshotHash, lineCount, createdAt, statKey, lineage) => {
      const row = (
        lineage.byteLength === 0
          ? insertEmptyLineageSnapshotStmt.get(
              path,
              snapshotHash,
              lineCount,
              createdAt,
              ANCHOR_GENERATION,
              statKey ?? null,
            )
          : insertSnapshotStmt.get(
              path,
              snapshotHash,
              lineCount,
              createdAt,
              ANCHOR_GENERATION,
              statKey ?? null,
              lineage,
            )
      ) as { snapshot_id: number } | undefined;
      return row?.snapshot_id;
    },
  };
}

export function ensureSnapshotSchema(db: DatabaseSync): void {
  ensureSnapshotTables(db);
}

onStoreOpen((db) => {
  ensureSnapshotSchema(db);
});

/**
 * The committed `file_snapshots.snapshot_hash` for this content — the materialization cache key
 * (spec §3.1.4). Callers that serve content name it so lease granting binds to the served
 * snapshot rather than whichever snapshot was created most recently.
 */
export function snapshotHashFor(content: string): string {
  return cacheKey(contentChecksum(content));
}

/** Line count of `content` without materializing the split array (walk total equals `splitLines(content).length`, empty content counting its one empty line — the visible count is `visibleLineTotal`, a different quantity no snapshot row stores). */
function contentLineCount(content: string): number {
  return walkLines(content).total;
}

/**
 * The one fail-closed view-consumption gate (#453 round-3): a loaded view is honored only when
 * it carries a ROW-bound brand for exactly this path, a precomputed snapshot hash was supplied
 * naming the current epoch, the view names that exact hash at the exact line count with the
 * row's snapshot id, AND that hash is bound to `content` (verified holder token, or the
 * recomputed `cacheKey(contentChecksum(content))`). Caller-minted (`loadedSnapshotViewFromBlob`)
 * views carry no row brand and are always rejected here, as are spoofs, cross-row/cross-path
 * views, and a view/hash minted for different content of the same line count.
 */
function trustedLoadedView(
  view: LoadedSnapshotView | undefined,
  precomputedSnapshotHash: string | undefined,
  lineCount: number,
  expectedPath: string,
  content: string,
  holder?: SnapshotChecksumHolder,
): LoadedSnapshotView | undefined {
  if (view === undefined || precomputedSnapshotHash === undefined) return undefined;
  if (!isCurrentSnapshotEpoch(precomputedSnapshotHash)) return undefined;
  const meta = rowBoundLoadedViewMeta(view);
  if (meta === null) return undefined;
  if (meta.path !== expectedPath) return undefined;
  if (meta.snapshotId !== view.snapshotId || meta.snapshotHash !== view.snapshotHash)
    return undefined;
  if (view.snapshotHash !== precomputedSnapshotHash || view.lineCount !== lineCount)
    return undefined;
  // Ref: docs/spec/content-addressed-line-identity-mvcc.md — a view/hash for content A must never serve identities for content B of the same line count: accept only on a holder token minted from this content string, else on the recomputed key for `content`.
  if (
    verifiedSnapshotChecksum(holder, content, precomputedSnapshotHash) === undefined &&
    cacheKey(contentChecksum(content)) !== precomputedSnapshotHash
  )
    return undefined;
  return view;
}

/**
 * Content-bound snapshot-row lookup (#453 round-3): a supplied precomputed key is verified
 * against `content` here — the snapshot hash is recomputed (one checksum) and the supplied key
 * is honored only on equality. A stale key (same line count, different content included) is
 * never trusted: the lookup proceeds under the computed key, so the row returned is always
 * the row for this content. A row whose line count disagrees with the content is a miss.
 */
function lookupSnapshotRow(
  stmts: ReturnType<typeof snapshotStmts>,
  path: string,
  content: string,
  precomputedSnapshotHash: string | undefined,
  holder?: SnapshotChecksumHolder,
): SnapshotRef | undefined {
  // Ref: docs/spec/content-addressed-line-identity-mvcc.md — token fast path: a holder minted from this very content string verifies by registry lookup, not recompute; every other key recomputes once below.
  const tokenChecksum =
    precomputedSnapshotHash !== undefined && isCurrentSnapshotEpoch(precomputedSnapshotHash)
      ? verifiedSnapshotChecksum(holder, content, precomputedSnapshotHash)
      : undefined;
  const computed =
    tokenChecksum !== undefined ? precomputedSnapshotHash! : cacheKey(contentChecksum(content));
  const key =
    precomputedSnapshotHash !== undefined &&
    isCurrentSnapshotEpoch(precomputedSnapshotHash) &&
    precomputedSnapshotHash === computed
      ? precomputedSnapshotHash
      : computed;
  const row = stmts.findSnapshot(path, key);
  if (row === undefined) return undefined;
  return row.line_count === contentLineCount(content) ? row : undefined;
}

/** The compact committed lineage rows of `content`'s snapshot, or `undefined` on a cache miss or
 * a foreign-generation row. Reads only `(line_number, line_id)`, the identity consumers' shape. */
function committedLineIdRows(
  stmts: SnapshotStmts,
  path: string,
  content: string,
  precomputedSnapshotHash?: string,
  holder?: SnapshotChecksumHolder,
): { line_number: number; line_id: number }[] | undefined {
  const row = lookupSnapshotRow(stmts, path, content, precomputedSnapshotHash, holder);
  if (!row || row.anchor_generation !== ANCHOR_GENERATION) return undefined;
  return stmts.lineageLineIds(row.snapshot_id);
}

/**
 * `line_id` -> current line coordinate for the content being edited (spec §3.1.1 steps 2-4).
 *
 * Prefers the committed `line_lineage(C)` when C has been materialized (the canonical pairing of
 * record, and what the read/edit load path writes before the edit runs); otherwise pairs S_latest
 * against the in-memory content so preview/no-persist and working-buffer edits still resolve leased
 * identities without writing a snapshot or touching `served_leases`.
 */
export function positionsByIdentity(
  store: HashStore,
  path: string,
  content: string,
  precomputedSnapshotHash?: string,
  snapshotView?: LoadedSnapshotView,
  holder?: SnapshotChecksumHolder,
): Map<number, number> {
  const map = new Map<number, number>();
  const trustedView = trustedLoadedView(
    snapshotView,
    precomputedSnapshotHash,
    contentLineCount(content),
    path,
    content,
    holder,
  );
  if (trustedView !== undefined) {
    const ids = trustedView.lineIds();
    for (let index = 0; index < ids.length; index++) map.set(ids[index]!, index + 1);
    return map;
  }
  const committed = committedLineIdRows(
    snapshotStmts(store.db),
    path,
    content,
    precomputedSnapshotHash,
    holder,
  );
  if (committed !== undefined) {
    for (const entry of committed) map.set(entry.line_id, entry.line_number);
    return map;
  }
  const byCurrLine = pairAgainstLatest(store, path, splitLines(content)).inherited;
  for (const [currLine, lineId] of byCurrLine) map.set(lineId, currLine);
  return map;
}

/**
 * The line identities of `content` by 1-based line number: entry `i` is the `line_id` line `i + 1`
 * holds in the committed `line_lineage(C)` when C has been materialized, else the id pairing
 * `S_latest` against `content` inherits (the preview/no-persist fallback). A line no committed
 * snapshot names is `null`. Same identity resolution as `positionsByIdentity`, built directly into
 * the working buffer's by-line array without an intermediate `line_id` map.
 */
export function lineIdsByLine(
  store: HashStore,
  path: string,
  content: string,
  precomputedLines?: readonly string[],
  precomputedSnapshotHash?: string,
  snapshotView?: LoadedSnapshotView,
  holder?: SnapshotChecksumHolder,
): (number | null)[] {
  const lines = precomputedLines ?? splitLines(content);
  const ids: (number | null)[] = Array.from<number | null>({ length: lines.length }).fill(null);
  const trustedView = trustedLoadedView(
    snapshotView,
    precomputedSnapshotHash,
    lines.length,
    path,
    content,
    holder,
  );
  if (trustedView !== undefined) {
    const viewIds = trustedView.lineIds();
    for (let index = 0; index < viewIds.length; index++) ids[index] = viewIds[index]!;
    return ids;
  }
  const committed = committedLineIdRows(
    snapshotStmts(store.db),
    path,
    content,
    precomputedSnapshotHash,
    holder,
  );
  if (committed !== undefined) {
    for (const entry of committed) {
      if (entry.line_number >= 1 && entry.line_number <= ids.length) {
        ids[entry.line_number - 1] = entry.line_id;
      }
    }
    return ids;
  }
  for (const [lineNumber, lineId] of pairAgainstLatest(store, path, lines).inherited) {
    if (lineNumber >= 1 && lineNumber <= ids.length) ids[lineNumber - 1] = lineId;
  }
  return ids;
}

/**
 * One row of the latest committed lineage: the line's coordinate, its immutable identity, the canon digest
 * pairing reads, the raw-line digest ordinal carry proves one spelling from, and the anchor the session
 * served for it.
 */
export interface SnapshotLineageEntry {
  lineNumber: number;
  lineId: number;
  canonHash: number;
  anchor: string;
  /** `raw_hash`; `undefined` on a legacy row, which is no raw evidence and fails the carry gate closed. */
  rawHash?: number | undefined;
}

/**
 * The newest committed lineage for `path`, in line order — the evidence a checksum-miss alignment pairs
 * drifted content against. `undefined` when the path has no committed snapshot or its lineage is empty, so
 * the caller can tell "no prior" apart from "prior with zero lines" and falls back to fresh allocation.
 */
export function latestLineageFor(
  store: HashStore,
  path: string,
): SnapshotLineageEntry[] | undefined {
  const stmts = snapshotStmts(store.db);
  const latest = stmts.latestSnapshot(path);
  if (!latest) return undefined;
  const rows = stmts.lineageEntries(latest.snapshot_id);
  if (rows.length === 0) return undefined;
  return rows.map((row) => ({
    lineNumber: row.line_number,
    lineId: row.line_id,
    canonHash: row.canon_hash,
    anchor: row.anchor,
    rawHash: row.raw_hash ?? undefined,
  }));
}

export function cacheKey(checksum: string): string {
  return epochKey({ canonVersion: CANON_VERSION, anchorGeneration: ANCHOR_GENERATION }) + checksum;
}

export function getSnapshot(
  store: HashStore,
  path: string,
  content: string,
  corruptPolicy: "delete" | "keep" = "delete",
  precomputedSnapshotHash?: string,
  holder?: SnapshotChecksumHolder,
): string[] | undefined {
  const row = lookupSnapshotRow(
    snapshotStmts(store.db),
    path,
    content,
    precomputedSnapshotHash,
    holder,
  );
  if (!row) return undefined;
  if (row.anchor_generation !== ANCHOR_GENERATION) {
    if (corruptPolicy === "delete") {
      withBusyRetry(() => {
        snapshotStmts(store.db).deleteSnapshot(row.snapshot_id);
      });
    }
    return undefined;
  }
  const bytes = resolveSnapshotLineageBytes(
    store.db,
    row.lineage_mode,
    row.lineage,
    row.line_count,
  );
  if (bytes === null) {
    if (corruptPolicy === "delete") {
      withBusyRetry(() => {
        snapshotStmts(store.db).deleteSnapshot(row.snapshot_id);
      });
    }
    return undefined;
  }
  const anchors = decodeSnapshotLineageAnchors(bytes);
  if (!isValidHashList(anchors)) {
    if (corruptPolicy === "delete") {
      withBusyRetry(() => {
        snapshotStmts(store.db).deleteSnapshot(row.snapshot_id);
      });
    }
    return undefined;
  }
  return anchors;
}

/**
 * The byte-backed view twin of `getSnapshot` (#453): same lookup, corrupt-row policy, and
 * valid-hash-list gate, but callers thread the one decoded view instead of re-decoding ids,
 * digests, and anchors at every seam. `undefined` exactly where `getSnapshot` would miss.
 */
export function getSnapshotView(
  store: HashStore,
  path: string,
  content: string,
  corruptPolicy: "delete" | "keep" = "delete",
  precomputedSnapshotHash?: string,
  holder?: SnapshotChecksumHolder,
): LoadedSnapshotView | undefined {
  const row = lookupSnapshotRow(
    snapshotStmts(store.db),
    path,
    content,
    precomputedSnapshotHash,
    holder,
  );
  if (!row) return undefined;
  const refuse = (): undefined => {
    if (corruptPolicy === "delete") {
      withBusyRetry(() => {
        snapshotStmts(store.db).deleteSnapshot(row.snapshot_id);
      });
    }
    return undefined;
  };
  if (row.anchor_generation !== ANCHOR_GENERATION) return refuse();
  if (!isCurrentSnapshotEpoch(row.snapshot_hash)) return refuse();
  const view = makeLoadedSnapshotViewFromRow({
    path,
    snapshotId: row.snapshot_id,
    snapshotHash: row.snapshot_hash,
    lineCount: row.line_count,
    lineage: resolveSnapshotLineageBytes(store.db, row.lineage_mode, row.lineage, row.line_count),
  });
  if (view === null) return refuse();
  const viewAnchors = view.anchors();
  if (!isValidHashList(viewAnchors)) return refuse();
  return view;
}

/**
 * The committed `line_lineage` anchors of `(path, snapshotHash)`. `undo_last_edit` serves these
 * verbatim when it adopts the pinned snapshot (spec §3.1.4 step 4: anchors are never re-derived),
 * so the restored rows are exactly the rows the adopted `line_id`s were leased for. Generation-only:
 * raw anchors are a function of raw bytes, so a canon-only change leaves them valid.
 */
export async function anchorsForSnapshotHash(
  path: string,
  snapshotHash: string,
): Promise<string[] | undefined> {
  if (!isCurrentRawAnchorGeneration(parseEpoch(snapshotHash)?.anchorGeneration)) return undefined;
  const store = await loadHashStore();
  const row = snapshotStmts(store.db).findSnapshot(path, snapshotHash);
  if (!row || row.anchor_generation !== ANCHOR_GENERATION) return undefined;
  const bytes = resolveSnapshotLineageBytes(
    store.db,
    row.lineage_mode,
    row.lineage,
    row.line_count,
  );
  if (bytes === null) return undefined;
  const anchors = decodeSnapshotLineageAnchors(bytes);
  if (!isValidHashList(anchors)) return undefined;
  return anchors;
}

/**
 * `anchorsForSnapshotHash` plus the packed anchor-word set of the same validated lineage,
 * in one row read: undo's displaced scan membership-tests current anchors by word against
 * this set instead of building a full `Set<string>` of the restored anchors (#455 round-2).
 * `undefined` under exactly the conditions `anchorsForSnapshotHash` returns `undefined`.
 */
export async function anchorsAndAnchorWordsForSnapshotHash(
  path: string,
  snapshotHash: string,
): Promise<{ anchors: string[]; words: Set<number> } | undefined> {
  if (!isCurrentRawAnchorGeneration(parseEpoch(snapshotHash)?.anchorGeneration)) return undefined;
  const store = await loadHashStore();
  const row = snapshotStmts(store.db).findSnapshot(path, snapshotHash);
  if (!row || row.anchor_generation !== ANCHOR_GENERATION) return undefined;
  const bytes = resolveSnapshotLineageBytes(
    store.db,
    row.lineage_mode,
    row.lineage,
    row.line_count,
  );
  if (bytes === null) return undefined;
  const anchors = decodeSnapshotLineageAnchors(bytes);
  if (!isValidHashList(anchors)) return undefined;
  const words = snapshotLineageAnchorWords(bytes);
  if (words === null) return undefined;
  return { anchors, words };
}

/**
 * The cohesive bundle every snapshot materialization seam takes: the file a snapshot belongs to,
 * the committed cache key that addresses it, and the line count / hashes / content that define it.
 */
export interface SnapshotDescriptor {
  path: string;
  /** The `file_snapshots.snapshot_hash` cache key — `CANON_VERSION:ANCHOR_GENERATION:xxh64(content)` (spec §3.1.4). */
  snapshotHash: string;
  lineCount: number;
  hashes: string[];
  content: string;
  /**
   * The caller's authoritative per-line identity (1-based line number -> `line_id`), one entry per
   * line of `content`, `null` for a line the caller created and has not allocated yet.
   *
   * When present, the commit persists this map verbatim and only `null` entries take fresh
   * counter ids; when absent, the engine derives identities by pairing against `S_latest`.
   */
  lineIds?: readonly (number | null)[];
  /**
   * The immutable content version this descriptor materializes, when the caller holds one: its
   * lines, anchors and lazy digest views are used directly instead of re-splitting and re-hashing.
   */
  /**
   * Normalized lines of `content` already split upstream, so materialization reuses them instead
   * of splitting the whole file again (read enrollment, hash identity, loader).
   */
  lines?: readonly string[];

  lineTable?: LineTable;
  /** Digests decoded single-pass from a lineage view/alignment (#453); used verbatim when lengths align. */
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
  /** Byte-backed committed view this descriptor adopts (#453); its digests/ids seed materialization. */
  snapshotView?: LoadedSnapshotView;
}

function planFor(options?: HashSnapshotUpsertOptions): MaterializePlan {
  return {
    retireLeases: options?.retireLeases === true,
    ...(options?.leases !== undefined ? { leases: options.leases } : {}),
    ...(options?.servedMirror !== undefined ? { servedMirror: options.servedMirror } : {}),
    ...(options?.statKey !== undefined ? { statKey: options.statKey } : {}),
    ...(options?.lines !== undefined ? { lines: options.lines } : {}),
  };
}

export function upsertSnapshot(
  store: HashStore,
  descriptor: SnapshotDescriptor,
  options?: HashSnapshotUpsertOptions,
): void {
  materializeSnapshot(store, descriptor, planFor(options));
}

/**
 * The served rows a materialization leases inside its own `BEGIN IMMEDIATE` (spec §3.1.2 step 5):
 * the `serve` of the lines whose content this transaction commits — the read window on the read
 * path, the diff rows on the edit path, the restored rows on the undo path. Carried by
 * `SnapshotAdoptOptions` so the grant shares the transaction instead of running as a second one.
 */
interface LeaseGrant {
  sessionKey: string;
  rows?: ReadonlyArray<{ position: number; hash: string | null }>;
  denseHashes?: readonly string[];
  refreshRemaining?: boolean;
}

/**
 * Adoption options: `retireLeases`, the served rows to lease in the same transaction, and the
 * served mirror write (`servedMirror`) that belongs with them — CAND-3 makes the whole post-write
 * commit (snapshot + lineage + retirement + lease grant + mirror) one `BEGIN IMMEDIATE` unit.
 */
export type SnapshotAdoptOptions = HashSnapshotUpsertOptions;

/**
 * Adopts the committed snapshot named by `descriptor.snapshotHash` (or materializes it on a
 * retention miss) inside `BEGIN IMMEDIATE` / `withBusyRetry`. Callers that hold an explicit pin —
 * `undo_last_edit` reads `file_undo.snapshot_hash` (spec §3.1.2) — pass it only on the current
 * epoch; a foreign-epoch pin is re-derived by the caller, so adoption binds to the canonical
 * current-epoch snapshot and a cache hit provably issues zero `line_id_counters` allocations.
 *
 * `options.leases` makes the adoption the WHOLE restore transaction: the authoritative
 * retirement update and the served-line lease upsert commit or roll back together with it.
 * `options.servedMirror` folds the served mirror write (and undo's displaced-anchor retirement)
 * into that same transaction, so no torn lease/mirror state can survive a mid-commit failure.
 */
export async function adoptPinnedSnapshotFor(
  descriptor: SnapshotDescriptor,
  options?: SnapshotAdoptOptions,
): Promise<void> {
  if (!isCurrentSnapshotEpoch(descriptor.snapshotHash)) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: `Refusing to adopt snapshot from another snapshot epoch: ${JSON.stringify(descriptor.snapshotHash)}.`,
    });
  }
  const store = await loadHashStore();
  materializeSnapshot(store, descriptor, planFor(options));
}

/**
 * One lineage row a stat-matched page read resolves (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md): the anchor to serve and the canon
 * digest the snapshot committed that line under, which the caller re-verifies against the bytes it
 * is about to show. A page that cannot be proven falls back to content-hash materialization — never
 * a stale anchor.
 */
interface StatLineageRow {
  lineNumber: number;
  anchor: string;
  canonHash: string;
}

/**
/**
 * A committed snapshot selected by file version (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md). `anchorsInRange` fetches ONLY the
 * overlapping lineage chunks for chunked rows (legacy rows slice their packed BLOB) and decodes
 * only the requested line range — never a materialization of the whole file's identity, and no
 * full-lineage view is minted on this path (#456). Throws when the range is invalid or not fully
 * present — provenance it cannot prove is provenance it will not serve.
 */
export interface StatMatchedSnapshot {
  snapshotHash: string;
  /** The content checksum carried by `snapshotHash` — the epoch suffix a read reports. */
  checksum: string;
  lineCount: number;
  snapshotId: number;
  anchorsInRange: (start: number, end: number) => StatLineageRow[];
}

/**
 * Finds the committed snapshot whose stamped stat identity names this file version (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md).
 *
 * Best-effort by design: a missing row, a foreign anchor generation, or an unreadable store is a
 * MISS, never an error — the caller falls back to content-hash materialization, which is the only
 * path that can prove an absent snapshot wrong or right.
 */
export async function findStatSnapshotFor(
  path: string,
  statKey: string,
): Promise<StatMatchedSnapshot | undefined> {
  let store: Awaited<ReturnType<typeof loadHashStore>>;
  try {
    store = await loadHashStore();
  } catch (error) {
    console.error("pi-better-edit: stat-identity lookup skipped:", error);
    return undefined;
  }
  try {
    const stmts = snapshotStmts(store.db);
    const row = stmts.findSnapshotByStat(path, statKey);
    if (
      row === undefined ||
      row.anchor_generation !== ANCHOR_GENERATION ||
      !isCurrentSnapshotEpoch(row.snapshot_hash)
    ) {
      return undefined;
    }
    const checksum = parseEpoch(row.snapshot_hash)?.checksum;
    if (checksum === undefined) {
      return undefined;
    }
    const lineageRow = stmts.lineageRow(row.snapshot_id);
    if (lineageRow === undefined) {
      return undefined;
    }
    return {
      snapshotHash: row.snapshot_hash,
      checksum,
      lineCount: row.line_count,
      snapshotId: row.snapshot_id,
      anchorsInRange: (start, end) => {
        const rangeBytes = resolveSnapshotLineageRangeBytes(
          store.db,
          lineageRow.lineage_mode,
          lineageRow.lineage,
          lineageRow.line_count,
          start,
          end,
        );
        if (rangeBytes === null) {
          throw new Error(
            `stat-identity snapshot ${row.snapshot_id} has an invalid packed lineage blob.`,
          );
        }
        const clampedStart = Math.max(0, start);
        const rows: StatLineageRow[] = decodeSnapshotLineageRange(
          rangeBytes,
          1,
          rangeBytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE,
        ).map((line) => ({
          lineNumber: line.lineNumber + clampedStart,
          anchor: line.anchor,
          canonHash: String(line.canonHash),
        }));
        if (rows.length !== end - start) {
          throw new Error(
            `stat-identity snapshot ${row.snapshot_id} has ${rows.length} lineage rows for lines ` +
              `${start + 1}-${end}; expected ${end - start}.`,
          );
        }
        return rows;
      },
    };
  } catch (error) {
    console.error("pi-better-edit: stat-identity lookup skipped:", error);
    return undefined;
  }
}

/** The file version an adoption restates: the path, its `stat(2)` identity, and the content it names. */
export interface StatSnapshotAdoption {
  path: string;
  statKey: string;
  snapshotHash: string;
}

/**
 * Adopts an already-committed snapshot on stat identity alone (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md): no content is hashed, no
 * lineage is written, only the leases and mirror a materialization owns are recorded.
 *
 * Returns `false` when the snapshot is no longer the row this file version names (a concurrent vacuum
 * or a re-stamp won the race). The caller must then take the content-hash path: it is the only writer
 * allowed to decide what this content's identity is. Retirement stays authoritative — a cache-hit read
 * still retires the leases its snapshot no longer covers (docs/.archive_adrs/0042-retention-runs-only-on-fresh-snapshot-commits.md §3.1.3).
 */
export async function adoptStatSnapshotFor(
  adoption: StatSnapshotAdoption,
  options?: SnapshotAdoptOptions,
): Promise<boolean> {
  if (!isCurrentSnapshotEpoch(adoption.snapshotHash)) {
    return false;
  }
  const store = await loadHashStore();
  const plan = planFor(options);
  return withBusyRetry(() => {
    store.db.exec("BEGIN IMMEDIATE");
    try {
      const row = snapshotStmts(store.db).findSnapshotByStat(adoption.path, adoption.statKey);
      if (
        row === undefined ||
        row.snapshot_hash !== adoption.snapshotHash ||
        row.anchor_generation !== ANCHOR_GENERATION
      ) {
        store.db.exec("ROLLBACK");
        return false;
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — range-only validation: fetch+validate ONLY the served span's chunks (leases rows/dense hashes); no full assembly, no minted view. An empty span still fail-closes on an unparseable chunked manifest or invalid legacy blob.
      const lineageRow = snapshotStmts(store.db).lineageRow(row.snapshot_id);
      const servedPositions: number[] = [];
      for (const servedRow of plan.leases?.rows ?? []) {
        if (servedRow.hash !== null) servedPositions.push(servedRow.position);
      }
      if (plan.leases?.denseHashes !== undefined) {
        for (let index = 0; index < plan.leases.denseHashes.length; index++)
          servedPositions.push(index);
      }
      if (plan.servedMirror?.denseHashes !== undefined) {
        for (let index = 0; index < plan.servedMirror.denseHashes.length; index++)
          servedPositions.push(index);
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — per-window spans, never one min..max span: each contiguous run of served positions resolves ONLY its overlapping chunks (a multi-window read never fetches the intermediate chunks), and the resolved bytes are threaded into the lease grant below so the range is resolved once per adoption.
      const resolvedRanges: ResolvedLineageRange[] = [];
      let rangesValid: boolean;
      if (lineageRow === undefined) {
        rangesValid = false;
      } else if (servedPositions.length === 0) {
        // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — empty-span adoption still fail-closes: chunked rows validate their first chunk fully (length+hash+anchors, catches line_count/manifest drift) without assembling the rest; legacy rows validate the blob already in hand. Retirement defers on an empty span (no validated range proves anything).
        if (lineageRow.lineage_mode === "chunked") {
          rangesValid =
            lineageRow.line_count === 0
              ? chunkHashKeysOfManifest(lineageRow.lineage, 0) !== null
              : resolveSnapshotLineageRangeBytes(
                  store.db,
                  lineageRow.lineage_mode,
                  lineageRow.lineage,
                  lineageRow.line_count,
                  0,
                  Math.min(lineageRow.line_count, 1024),
                ) !== null;
        } else {
          rangesValid =
            prepareSnapshotLineage(lineageRow.lineage, lineageRow.line_count, {
              snapshotId: row.snapshot_id,
              snapshotHash: row.snapshot_hash,
            }) !== null;
        }
      } else if (
        servedPositions.some(
          (position) =>
            !Number.isInteger(position) || position < 0 || position >= lineageRow.line_count,
        )
      ) {
        rangesValid = false;
      } else {
        rangesValid = true;
        const sorted = [...new Set(servedPositions)].sort((a, b) => a - b);
        let runStart = sorted[0]!;
        let previous = sorted[0]!;
        const runs: Array<{ start: number; endExclusive: number }> = [];
        for (let index = 1; index <= sorted.length; index++) {
          const position = sorted[index];
          if (position !== previous + 1) {
            runs.push({ start: runStart, endExclusive: previous + 1 });
            runStart = position!;
          }
          previous = position ?? previous;
        }
        for (const run of runs) {
          const bytes = resolveSnapshotLineageRangeBytes(
            store.db,
            lineageRow.lineage_mode,
            lineageRow.lineage,
            lineageRow.line_count,
            run.start,
            run.endExclusive,
          );
          if (bytes === null) {
            rangesValid = false;
            break;
          }
          resolvedRanges.push({ startIndex: run.start, bytes });
        }
      }
      if (!rangesValid) {
        store.db.exec("ROLLBACK");
        // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — range fetches above stamped the validated-chunk cache inside this transaction; rollback restores the generation, so drop the cache before any ABA return to a stamped value (#456 round-3 fix B).
        clearValidatedLineageChunkCache(store.db);
        return false;
      }
      const now = Date.now();
      // Ref: docs/.archive_adrs/0042-retention-runs-only-on-fresh-snapshot-commits.md
      if (plan.retireLeases) {
        retireAbsentLeasesInRange(
          store.db,
          adoption.path,
          row.snapshot_hash,
          now,
          resolvedRanges.map((range) => range.bytes),
          () =>
            lineageRow === undefined
              ? null
              : resolveSnapshotLineageBytes(
                  store.db,
                  lineageRow.lineage_mode,
                  lineageRow.lineage,
                  lineageRow.line_count,
                ),
        );
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — mirror BEFORE grant: a corrupt/detached old binding dropped by the mirror write must not delete the just-granted leases (mirror-without-leases commit); the grant lands after any drop, in the same transaction.
      recordMaterializedMirror(store.db, plan.servedMirror, adoption.path, adoption.snapshotHash);
      grantMaterializedLeases(
        store.db,
        plan.leases,
        adoption.path,
        adoption.snapshotHash,
        undefined,
        resolvedRanges,
      );
      store.db.exec("COMMIT");
      return true;
    } catch (error) {
      try {
        store.db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        console.error("[snapshot-store] failed to rollback stat adoption:", rollbackError);
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — clear AFTER the rollback try-catch (persist/reclaim pattern): a failing ROLLBACK must not skip cache invalidation (round-4).
      clearValidatedLineageChunkCache(store.db);
      throw error;
    }
  });
}

interface InheritedIdentities {
  /** current line number -> `line_id` inherited from S_latest (spec §3.1.3.2). */
  inherited: Map<number, number>;
}

function requireLineId(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: `line id must be a uint32, got ${String(value)}.`,
    });
  }
  return value >>> 0;
}

/**
 * Reads the caller's working-buffer identity by 1-based line number: entry `i` is line `i + 1`,
 * `null` meaning "created by this batch, allocate a fresh id". Absent entries (a caller whose map and
 * content lengths disagree) are treated as created lines, so identity is never guessed.
 */
function workingBufferIdentityAt(
  lineIds: readonly (number | null)[] | undefined,
  inherited: Map<number, number> | undefined,
  lineNumber: number,
): number | undefined {
  if (lineIds !== undefined) {
    const lineId = lineIds[lineNumber - 1];
    return typeof lineId === "number" ? lineId : undefined;
  }
  return inherited?.get(lineNumber);
}

/**
 * Pairs `curr` against `S_latest` (spec §3.1.3.2 / §3.2.4 step 1): every line `pairLineage` pairs
 * keeps its exact previous `line_id`, including a homogeneous run's ordinal carry; unpaired lines
 * are the batch's inserted lines and take a fresh counter block. With no prior snapshot for the
 * path, every line is unpaired.
 */
function inheritedFromLatest(
  store: HashStore,
  path: string,
  curr: readonly LineageLine[],
): InheritedIdentities {
  const inherited = new Map<number, number>();
  const stmts = snapshotStmts(store.db);
  const latest = stmts.latestSnapshot(path);
  if (!latest) return { inherited };
  const previous = stmts.lineagePairing(latest.snapshot_id);
  if (previous.length === 0) return { inherited };
  const prev: LineageLine[] = previous.map((row) => ({
    lineNumber: row.line_number,
    canonHash: row.canon_hash,
    rawHash: row.raw_hash ?? undefined,
  }));
  const byLineNumber = new Map(previous.map((row) => [row.line_number, row.line_id]));
  for (const [prevLine, currLine] of pairLineage(prev, curr)) {
    const lineId = byLineNumber.get(prevLine);
    if (lineId !== undefined) inherited.set(currLine, lineId);
  }
  return { inherited };
}

function pairAgainstLatest(
  store: HashStore,
  path: string,
  lines: readonly string[],
): InheritedIdentities {
  const currCanon = new Uint32Array(lines.length);
  const currRaw = new Uint32Array(lines.length);
  fillLineDigests(lines, currCanon, currRaw);
  const curr: LineageLine[] = lines.map((_, index) => ({
    lineNumber: index + 1,
    canonHash: currCanon[index]!,
    rawHash: currRaw[index]!,
  }));
  return inheritedFromLatest(store, path, curr);
}

/** True when supplied canon/raw digests reproduce `lines` exactly (#453 round-1 P3): a mismatched cache is refilled from the lines instead of trusted. */
export function digestsMatchLines(
  lines: readonly string[],
  canonHashes: Uint32Array,
  rawHashes: Uint32Array,
): boolean {
  if (canonHashes.length !== lines.length || rawHashes.length !== lines.length) return false;
  const expectedCanon = new Uint32Array(lines.length);
  const expectedRaw = new Uint32Array(lines.length);
  fillLineDigests(lines, expectedCanon, expectedRaw);
  for (let index = 0; index < lines.length; index++) {
    if (canonHashes[index] !== expectedCanon[index] || rawHashes[index] !== expectedRaw[index]) {
      return false;
    }
  }
  return true;
}

/**
 * Fresh materializations index hashes by line number, encode a lineage BLOB whose width is
 * `lineCount`, and derive canon/raw digests per line. Any disagreement between those three
 * lengths is an internal invariant failure that must roll the transaction back, never a default
 * empty line persisted as valid lineage. Adopt-existing never reaches this check.
 */
function assertMaterializeAlignment(
  path: string,
  lineCount: number,
  hashesLength: number,
  linesLength: number,
): void {
  if (hashesLength !== lineCount || linesLength !== hashesLength) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message:
        `Snapshot materialization alignment mismatch for ${path}: ` +
        `lineCount=${lineCount}, hashes=${hashesLength}, lines=${linesLength}.`,
    });
  }
}

/** The one transaction's own options: retirement is authoritative-only, `leases` adds the grant, `servedMirror` the mirror write, `statKey` the observed file version (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md). */
interface MaterializePlan {
  retireLeases: boolean;
  leases?: LeaseGrant;
  servedMirror?: HashSnapshotUpsertOptions["servedMirror"];
  statKey?: string;

  lines?: readonly string[];
}

/**
 * The served-mirror step of the materialization transaction (CAND-3): writes the served mirror —
 * and the displaced-anchor retirement the record owns — on the caller's open `BEGIN IMMEDIATE`,
 * so the `served_leases` grant above and the mirror rows commit or roll back as one unit.
 */
function recordMaterializedMirror(
  db: DatabaseSync,
  mirror: HashSnapshotUpsertOptions["servedMirror"],
  path: string,
  snapshotHash?: string,
  provenBinding?: { snapshotId: number; snapshotHash: string; lineCount: number },
): void {
  if (!mirror) return;
  const write =
    mirror.rows !== undefined
      ? { rows: mirror.rows }
      : {
          denseHashes: mirror.denseHashes,
          ...(snapshotHash !== undefined ? { snapshotHash } : {}),
        };
  recordServedMirrorInTransaction(db, mirror.sessionKey, path, write, {
    ...(mirror.shape !== undefined ? { shape: mirror.shape } : {}),
    ...(mirror.retireAnchors !== undefined ? { retireAnchors: mirror.retireAnchors } : {}),
    ...(provenBinding !== undefined ? { provenBinding } : {}),
  });
}

/**
 * The lease-grant step of the materialization transaction (spec §3.1.2 step 5): leases the served
 * rows bound to the snapshot the transaction just committed. Runs on the caller's open
 * `BEGIN IMMEDIATE` and lets a failure propagate, so snapshot, lineage, retirement and leases
 * commit or roll back as one unit.
 */
function grantMaterializedLeases(
  db: DatabaseSync,
  leases: LeaseGrant | undefined,
  path: string,
  snapshotHash: string,
  validatedLineage?: ValidatedSnapshotLineage | null,
  resolvedRanges?: readonly ResolvedLineageRange[],
): void {
  if (!leases) return;
  const grantOptions = {
    ...(leases.refreshRemaining === true ? { refreshRemaining: true } : {}),
    ...(validatedLineage !== undefined ? { validatedLineage } : {}),
    ...(resolvedRanges !== undefined ? { resolvedLineageRanges: resolvedRanges } : {}),
  };
  const strategy =
    leases.denseHashes !== undefined
      ? grantDenseLeasesInTransaction(
          db,
          leases.sessionKey,
          path,
          leases.denseHashes,
          snapshotHash,
          grantOptions,
        )
      : grantLeasesInTransaction(
          db,
          leases.sessionKey,
          path,
          leases.rows ?? [],
          snapshotHash,
          grantOptions,
        );
  const liveCount = leases.denseHashes?.length ?? leases.rows?.length ?? 0;
  if (strategy === "none" && liveCount > 0) {
    reportDiagnostic(
      "snapshot-store",
      `[snapshot-store] lease grant skipped (no matching snapshot or lineage): path=${path} rows=${liveCount}`,
    );
  }
}

// Ref: docs/.archive_adrs/0017-lru-vacuum-supersedes-epoch-concurrency.md
const softOverflowWarnedByDb = new WeakMap<DatabaseSync, boolean>();

/**
 * Emit the one operator-visible soft-overflow warning for a vacuum pass (spec §3.6.1).
 * Warns only when `result.overSoftOverflow` holds and only on the transition into that state
 * for the given store instance; silent otherwise. Never throws: a diagnostic failure must not
 * fail the read or edit that already committed.
 */
export function reportVacuumSoftOverflow(db: DatabaseSync, result: VacuumResult): void {
  try {
    if (!result.overSoftOverflow) {
      softOverflowWarnedByDb.set(db, false);
      return;
    }
    if (softOverflowWarnedByDb.get(db) === true) return;
    softOverflowWarnedByDb.set(db, true);
    reportWarning(
      "snapshot-store",
      `[snapshot-store] vacuum soft overflow: totalBytes=${result.totalBytes} ` +
        `pinnedBytes=${result.pinnedBytes} deferredBytes=${result.deferredBytes} ` +
        `over the 50 MB budget; pinned snapshots are never evicted and this state ` +
        `is expected to lapse as leases expire.`,
    );
  } catch {
    // HACK: a warning whose emission failed must not fail the store it reports on.
  }
}

/**
 * What the materialization body did: the canonical row plus whether THIS transaction inserted it.
 * Retention is only owed by the transaction that inserted a fresh row — adoption cannot grow the
 * store, and charging a global sweep to every read is what made the read path seconds-slow.
 */
interface MaterializedSnapshot {
  snapshotId: number;
  inserted: boolean;
}

/**
 * The materialization body: commits (or adopts) the canonical snapshot for `(path, snapshotHash)` on
 * the caller's OPEN `BEGIN IMMEDIATE`; returns `{snapshotId, inserted}`, or `undefined` when a
 * concurrent writer committed the same `(path, snapshot_hash)` first — the caller owns the rollback
 * and the retry.
 */
function materializeSnapshotInTxn(
  store: HashStore,
  descriptor: SnapshotDescriptor,
  plan: MaterializePlan,
): MaterializedSnapshot | undefined {
  const { path, snapshotHash, lineCount, hashes, content, lineTable, lineIds } = descriptor;
  if (!isCurrentSnapshotEpoch(snapshotHash)) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: `Refusing to materialize snapshot outside the current epoch: ${JSON.stringify(snapshotHash)}.`,
    });
  }
  const { retireLeases, leases, servedMirror, statKey, lines: planLines } = plan;
  const stmts = snapshotStmts(store.db);
  const meta = stmts.findSnapshotMeta(path, snapshotHash);
  if (
    meta !== undefined &&
    meta.anchor_generation === ANCHOR_GENERATION &&
    meta.line_count === lineCount &&
    leases === undefined &&
    servedMirror === undefined &&
    statKey === undefined &&
    retireLeases &&
    stmts.countActiveLeases(path) === 0
  ) {
    const view = descriptor.snapshotView;
    const viewMeta = rowBoundLoadedViewMeta(view);
    const viewAnchors =
      view !== undefined &&
      viewMeta !== null &&
      viewMeta.path === path &&
      viewMeta.snapshotId === meta.snapshot_id &&
      viewMeta.snapshotHash === snapshotHash &&
      isCurrentSnapshotEpoch(view.snapshotHash)
        ? view.anchors()
        : undefined;
    if (
      view !== undefined &&
      viewAnchors !== undefined &&
      view.snapshotHash === snapshotHash &&
      view.lineCount === lineCount &&
      viewAnchors.length === hashes.length &&
      viewAnchors.every((anchor, index) => anchor === hashes[index])
    ) {
      assertMaterializeAlignment(
        path,
        lineCount,
        hashes.length,
        lineTable?.lines.length ?? descriptor.lines?.length ?? planLines?.length ?? hashes.length,
      );
      return { snapshotId: meta.snapshot_id, inserted: false };
    }
  }
  const existing = stmts.findSnapshot(path, snapshotHash);
  if (existing) {
    const existingBytes =
      existing.anchor_generation === ANCHOR_GENERATION
        ? resolveSnapshotLineageBytes(
            store.db,
            existing.lineage_mode,
            existing.lineage,
            existing.line_count,
          )
        : null;
    const existingLineage =
      existingBytes !== null
        ? prepareSnapshotLineage(existingBytes, existing.line_count, {
            snapshotId: existing.snapshot_id,
            snapshotHash: existing.snapshot_hash,
          })
        : null;
    const existingAdoptable =
      existingLineage !== null &&
      existing.line_count === lineCount &&
      snapshotLineageAnchorsMatch(existingBytes, hashes);
    if (existingAdoptable) {
      if (retireLeases) {
        retireAbsentLeases(store.db, path, existing.snapshot_id, Date.now(), existingLineage);
      }
      recordMaterializedMirror(store.db, servedMirror, path, snapshotHash, {
        snapshotId: existing.snapshot_id,
        snapshotHash,
        lineCount: existing.line_count,
      });
      grantMaterializedLeases(store.db, leases, path, snapshotHash, existingLineage);
      if (statKey !== undefined) stmts.setSnapshotStatKey(existing.snapshot_id, statKey);
      return { snapshotId: existing.snapshot_id, inserted: false };
    }
    stmts.deleteSnapshot(existing.snapshot_id);
  }
  const lines: readonly string[] | undefined = lineTable?.lines ?? descriptor.lines ?? planLines;
  let canonHashes: Uint32Array;
  let rawHashes: Uint32Array;
  let walkedRows: LineageLine[] | undefined;
  if (lineTable !== undefined) {
    assertMaterializeAlignment(path, lineCount, hashes.length, lines!.length);
    const digests = lineTable.digests();
    canonHashes = digests.canonHashes;
    rawHashes = digests.rawHashes;
  } else if (descriptor.canonHashes !== undefined && descriptor.rawHashes !== undefined) {
    const branded = brandedLineDigestsOf(descriptor.canonHashes, descriptor.rawHashes);
    const lengthsAlign =
      descriptor.canonHashes.length === hashes.length &&
      descriptor.rawHashes.length === hashes.length &&
      (lines === undefined || lines.length === hashes.length);
    if (branded !== null && branded !== undefined && lengthsAlign) {
      assertMaterializeAlignment(path, lineCount, hashes.length, lines?.length ?? hashes.length);
      canonHashes = branded.canonHashes;
      rawHashes = branded.rawHashes;
    } else if (
      lengthsAlign &&
      lines !== undefined &&
      digestsMatchLines(lines, descriptor.canonHashes, descriptor.rawHashes)
    ) {
      assertMaterializeAlignment(path, lineCount, hashes.length, lines.length);
      canonHashes = Uint32Array.from(descriptor.canonHashes);
      rawHashes = Uint32Array.from(descriptor.rawHashes);
    } else if (lines !== undefined) {
      assertMaterializeAlignment(path, lineCount, hashes.length, lines.length);
      canonHashes = new Uint32Array(hashes.length);
      rawHashes = new Uint32Array(hashes.length);
      fillLineDigests(lines, canonHashes, rawHashes);
    } else if (content === "" && hashes.length === 0) {
      assertMaterializeAlignment(path, lineCount, hashes.length, 0);
      canonHashes = new Uint32Array(0);
      rawHashes = new Uint32Array(0);
      walkedRows = [];
    } else {
      const expected = hashes.length;
      const canon = new Uint32Array(expected);
      const raw = new Uint32Array(expected);
      const pairing: LineageLine[] | undefined = lineIds === undefined ? [] : undefined;
      let count = 0;
      walkLines(content, [], (line, index) => {
        const { canonHash, rawHash } = lineDigestsU32(line);
        if (index < expected) {
          canon[index] = canonHash;
          raw[index] = rawHash;
        }
        if (pairing !== undefined) {
          pairing.push({ lineNumber: index + 1, canonHash, rawHash });
        }
        count++;
      });
      assertMaterializeAlignment(path, lineCount, expected, count);
      canonHashes = canon;
      rawHashes = raw;
      walkedRows = pairing;
    }
  } else {
    const view = descriptor.snapshotView;
    const viewMeta = rowBoundLoadedViewMeta(view);
    const viewDigests =
      view !== undefined && viewMeta !== null && viewMeta.path === path
        ? view.digests()
        : undefined;
    if (
      view !== undefined &&
      viewMeta !== null &&
      viewMeta.path === path &&
      viewMeta.snapshotHash === snapshotHash &&
      viewMeta.snapshotId === view.snapshotId &&
      isCurrentSnapshotEpoch(view.snapshotHash) &&
      viewDigests !== undefined &&
      view.snapshotHash === snapshotHash &&
      view.lineCount === hashes.length &&
      viewDigests.rawHashes !== undefined &&
      (lines === undefined ||
        digestsMatchLines(lines, viewDigests.canonHashes, viewDigests.rawHashes))
    ) {
      assertMaterializeAlignment(path, lineCount, hashes.length, lines?.length ?? hashes.length);
      canonHashes = viewDigests.canonHashes;
      rawHashes = viewDigests.rawHashes;
    } else if (lines !== undefined) {
      assertMaterializeAlignment(path, lineCount, hashes.length, lines.length);
      canonHashes = new Uint32Array(hashes.length);
      rawHashes = new Uint32Array(hashes.length);
      fillLineDigests(lines, canonHashes, rawHashes);
    } else if (content === "" && hashes.length === 0) {
      assertMaterializeAlignment(path, lineCount, hashes.length, 0);
      canonHashes = new Uint32Array(0);
      rawHashes = new Uint32Array(0);
      walkedRows = [];
    } else {
      const expected = hashes.length;
      const canon = new Uint32Array(expected);
      const raw = new Uint32Array(expected);
      const pairing: LineageLine[] | undefined = lineIds === undefined ? [] : undefined;
      let count = 0;
      walkLines(content, [], (line, index) => {
        const { canonHash, rawHash } = lineDigestsU32(line);
        if (index < expected) {
          canon[index] = canonHash;
          raw[index] = rawHash;
        }
        if (pairing !== undefined) {
          pairing.push({ lineNumber: index + 1, canonHash, rawHash });
        }
        count++;
      });
      assertMaterializeAlignment(path, lineCount, expected, count);
      canonHashes = canon;
      rawHashes = raw;
      walkedRows = pairing;
    }
  }
  let inherited: Map<number, number> | undefined;
  if (lineIds === undefined) {
    inherited =
      walkedRows !== undefined
        ? inheritedFromLatest(store, path, walkedRows).inherited
        : pairAgainstLatest(store, path, lines ?? []).inherited;
  }
  let freshIds = 0;
  for (let lineNumber = 1; lineNumber <= hashes.length; lineNumber++) {
    if (workingBufferIdentityAt(lineIds, inherited, lineNumber) === undefined) freshIds++;
  }
  const startId = freshIds > 0 ? stmts.allocateLineIds(path, freshIds) : 0;
  let nextFreshId = startId;
  const ids = new Uint32Array(hashes.length);
  for (let lineNumber = 1; lineNumber <= hashes.length; lineNumber++) {
    ids[lineNumber - 1] = requireLineId(
      workingBufferIdentityAt(lineIds, inherited, lineNumber) ?? nextFreshId++,
    );
  }
  let insertedId: number | undefined;
  const insertedLineage = encodeAndBindCheckedSnapshotLineageColumns(
    hashes,
    ids,
    canonHashes,
    rawHashes,
    (bytes) => {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456
      const predecessor = stmts.latestLineageMeta(path);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — predecessor reuse needs only its manifest + line count: persist hashes the new chunks, bulk-checks existence/length, and byte-compares only dirty/cache-miss chunks. No full predecessor assembly, no predecessor key set. (A legacy packed predecessor manifest parses to null and takes the dirty path.)
      const manifest = persistLineageChunks(
        store.db,
        bytes,
        predecessor !== undefined
          ? { manifest: predecessor.lineage, lineCount: predecessor.line_count }
          : undefined,
        { anchorsValidated: true },
      );
      insertedId = stmts.insertSnapshot(
        path,
        snapshotHash,
        lineCount,
        Date.now(),
        statKey,
        manifest,
      );
      return insertedId === undefined ? null : { snapshotId: insertedId, snapshotHash };
    },
  );
  if (insertedLineage === null) {
    return undefined;
  }
  const committedId = insertedId!;
  if (retireLeases) {
    retireAbsentLeases(store.db, path, committedId, Date.now(), insertedLineage);
  }
  recordMaterializedMirror(store.db, servedMirror, path, snapshotHash, {
    snapshotId: committedId,
    snapshotHash,
    lineCount,
  });
  grantMaterializedLeases(store.db, leases, path, snapshotHash, insertedLineage);
  return { snapshotId: committedId, inserted: true };
}
/**
 * Commits (or adopts) the canonical snapshot for `(path, snapshotHash)` in its own
 * `BEGIN IMMEDIATE`; returns `{snapshotId, inserted}` for the caller's retention decision.
 * A conflict re-enters with `isConflictRetry` and throws if it cannot adopt a canonical row.
 */
function materializeSnapshot(
  store: HashStore,
  descriptor: SnapshotDescriptor,
  plan: MaterializePlan,
): MaterializedSnapshot {
  for (let attempt = 0; ; attempt++) {
    const materialized = withBusyRetry(() => {
      store.db.exec("BEGIN IMMEDIATE");
      try {
        const committed = materializeSnapshotInTxn(store, descriptor, plan);
        if (committed === undefined) {
          store.db.exec("ROLLBACK");
          clearValidatedLineageChunkCache(store.db);
          return undefined;
        }
        store.db.exec("COMMIT");
        return committed;
      } catch (error) {
        try {
          store.db.exec("ROLLBACK");
        } catch (rollbackError: unknown) {
          reportDiagnostic(
            "snapshot-store",
            "[snapshot-store] failed to rollback transaction:",
            rollbackError,
          );
        }
        // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — clear AFTER the rollback try-catch: a failing ROLLBACK must not skip cache invalidation (round-4).
        clearValidatedLineageChunkCache(store.db);
        throw error;
      }
    });
    if (materialized === undefined) {
      if (attempt > 0) {
        throw new Error(
          `Unresolvable snapshot conflict for ${descriptor.path} (${descriptor.snapshotHash}): canonical row missing after conflict.`,
        );
      }
      continue;
    }
    if (materialized.inserted) {
      try {
        const vacuumResult = vacuumSnapshots(store.db, {
          protectSnapshotIds: [materialized.snapshotId],
        });
        reportVacuumSoftOverflow(store.db, vacuumResult);
      } catch (error) {
        console.error("[snapshot-store] vacuum failed:", error);
      }
    }
    return materialized;
  }
}

/**
 * One file's materialization ask in a multi-file batch: the descriptor to commit and the options that
 * grant its served leases inside the same transaction.
 */
export interface SnapshotEnrollment {
  descriptor: SnapshotDescriptor;
  options?: HashSnapshotUpsertOptions;
}

/**
 * Enrolls several files' materializations in ONE `BEGIN IMMEDIATE`: every descriptor's snapshot +
 * lineage + retirement + lease grant commits or rolls back as a unit, so a multi-file read can never
 * lease anchors for one file while losing another file's snapshot.
 *
 * A conflict on any descriptor rolls the whole batch back and re-enters once, which then adopts the
 * canonical rows the concurrent writer committed (see `materializeSnapshotInTxn`).
 */
function materializeBatch(
  store: HashStore,
  descriptors: readonly SnapshotDescriptor[],
  plans: readonly MaterializePlan[],
): number[] {
  for (let attempt = 0; ; attempt++) {
    const materialized = withBusyRetry(() => {
      store.db.exec("BEGIN IMMEDIATE");
      try {
        const committed: MaterializedSnapshot[] = [];
        for (const [index, descriptor] of descriptors.entries()) {
          const plan = plans[index];
          if (plan === undefined) {
            throw new Error(`Missing materialize plan at index ${index} for ${descriptor.path}`);
          }
          const outcome = materializeSnapshotInTxn(store, descriptor, plan);
          if (outcome === undefined) {
            store.db.exec("ROLLBACK");
            clearValidatedLineageChunkCache(store.db);
            return undefined;
          }
          committed.push(outcome);
        }
        store.db.exec("COMMIT");
        return committed;
      } catch (error) {
        try {
          store.db.exec("ROLLBACK");
        } catch (rollbackError: unknown) {
          reportDiagnostic(
            "snapshot-store",
            "[snapshot-store] failed to rollback batch transaction:",
            rollbackError,
          );
        }
        // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — clear AFTER the rollback try-catch: a failing ROLLBACK must not skip cache invalidation (round-4).
        clearValidatedLineageChunkCache(store.db);
        throw error;
      }
    });
    if (materialized === undefined) {
      if (attempt > 0) {
        throw new Error(
          `Unresolvable snapshot conflict for ${descriptors.map((entry) => entry.path).join(", ")}: canonical row missing after conflict.`,
        );
      }
      continue;
    }
    const snapshotIds = materialized.map((entry) => entry.snapshotId);
    if (materialized.some((entry) => entry.inserted)) {
      try {
        const vacuumResult = vacuumSnapshots(store.db, { protectSnapshotIds: snapshotIds });
        reportVacuumSoftOverflow(store.db, vacuumResult);
      } catch (error) {
        console.error("[snapshot-store] vacuum failed:", error);
      }
    }
    return snapshotIds;
  }
}

function upsertSnapshots(store: HashStore, entries: readonly SnapshotEnrollment[]): void {
  materializeBatch(
    store,
    entries.map((entry) => entry.descriptor),
    entries.map((entry) => planFor(entry.options)),
  );
}

/** Enrolls every entry's snapshot, lineage, retirement and lease grant in ONE transaction. */
export async function upsertSnapshotsFor(entries: readonly SnapshotEnrollment[]): Promise<void> {
  if (entries.length === 0) return;
  const store = await loadHashStore();
  upsertSnapshots(store, entries);
}

export async function pruneMissingAll(): Promise<void> {
  const store = await loadHashStore();
  await pruneMissing(store);
}

export async function upsertSnapshotFor(
  descriptor: SnapshotDescriptor,
  options?: HashSnapshotUpsertOptions,
): Promise<void> {
  const store = await loadHashStore();
  upsertSnapshot(store, descriptor, options);
}

const STAT_BATCH = 64;

async function statMissing(rows: { path: string }[]): Promise<string[]> {
  const missing: string[] = [];
  for (let i = 0; i < rows.length; i += STAT_BATCH) {
    const batch = rows.slice(i, i + STAT_BATCH);
    const results = await Promise.all(
      batch.map(async (row) => {
        try {
          await stat(row.path);
          return undefined;
        } catch {
          return row.path;
        }
      }),
    );
    for (const path of results) {
      if (path !== undefined) missing.push(path);
    }
  }
  return missing;
}

export async function pruneMissing(store: HashStore): Promise<void> {
  const rows = snapshotStmts(store.db).allPaths();
  const missing = await statMissing(rows);
  if (missing.length === 0) return;
  withStore(() => {
    const stmts = snapshotStmts(store.db);
    for (const path of missing) {
      const heldIdentity = stmts.countSnapshots(path) > 0 || stmts.countLeases(path) > 0;
      stmts.deleteByPath(path);
      deleteUndoForPath(store, path);
      deleteServedByPath(store, path);
      if (!heldIdentity) {
        stmts.deleteCounter(path);
      }
    }
  });
}
