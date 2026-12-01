import { DatabaseSync } from "node:sqlite";
import { loadHashStore, onStoreOpen, ensureFileUndoSchema, type HashStore } from "./hash-store.js";
import { withBusyRetry, getCached } from "./store-kernel/index.js";
import { ANCHOR_GENERATION } from "./hashline/hash-identity.js";
import { isValidHashList } from "./hashline/alphabet.js";

export interface UndoRecord {
  content: string;
  bom: string;
  ending: string;
  /** The terminator the edit actually wrote; NULL/absent on a pre-#313 row (fall back to `ending`). */
  effectiveEnding?: string | null;
  /** 1 when the pre-image bytes spelled two or more terminator kinds, so undo cannot rebuild it. */
  preImageMixed?: number | null;
  hashes: string[];
  resultContent: string;
  /**
   * The anchor generation the stored hashes were derived under. Absent (or 0) is a
   * pre-generation row: never adopted as current — the undo path re-derives instead.
   */
  anchorGeneration?: number | null;
  snapshotHash?: string | null;
  /**
   * (ticket-04b §4) The correlated multi-file cut transaction this row belongs to; `null` is an
   * ordinary single-file edit. Both files' rows of one cut share the same id, so undo of either
   * file can load and revert EVERY file of the transaction.
   */
  transactionId?: string | null;
  /**
   * (04b-rem P2-2/P2-3) The RAW pre-transaction text the file had before the first rename — not
   * the canonical fold. The admission round-trip guard makes re-encoding byte-identical, so a
   * rollback or repair writes `Buffer.from(rawPre, "utf-8")` and restores the exact bytes found.
   * `null` is a row from before this column, or an ordinary single-file edit.
   */
  rawPre?: string | null;
  /**
   * (ADR-0021 §8) The session that owns this entry. Absent on a legacy `(NULL, path)` row: there is
   * no owner to recover, so it is never adopted and reads as no history for every session. A write
   * that carries no key leaves it absent rather than inventing one.
   */
  sessionId?: string | null;
}

export type CutIntentDirection = "revert" | null;

export interface CutIntent {
  txnId: string;
  targetPath: string;
  direction: CutIntentDirection;
}

export interface UndoStmts {
  undoUpsert: (
    path: string,
    sessionId: string | null,
    content: string,
    bom: string,
    ending: string,
    effectiveEnding: string,
    preImageMixed: number,
    hashes: string,
    resultContent: string,
    snapshotHash: string | null,
    transactionId: string | null,
    rawPre: string | null,
    anchorGeneration: number,
    updatedAt: number,
  ) => void;
  undoGet: (sessionKey: string, path: string) => Record<string, unknown> | undefined;
  undoDelete: (sessionKey: string, path: string) => void;
  undoDeletePath: (path: string) => void;
  undoGetTransaction: (transactionId: string, sessionKey: string) => Record<string, unknown>[];
  undoDeleteTransaction: (transactionId: string, sessionKey: string) => void;
  undoGetTransactionRows: (transactionId: string) => Record<string, unknown>[];
  undoDeleteTransactionRows: (transactionId: string) => void;
  intentUpsert: (
    txnId: string,
    targetPath: string,
    direction: CutIntentDirection,
    createdAt: number,
  ) => void;
  intentList: () => { txn_id: string; target_path: string; direction: string | null }[];
  intentDelete: (txnId: string) => void;
}

const stmtsCache = new WeakMap<DatabaseSync, UndoStmts>();

export function undoStmts(db: DatabaseSync): UndoStmts {
  return getCached(db, stmtsCache, buildStmts);
}

function buildStmts(db: DatabaseSync): UndoStmts {
  const undoUpsertStmt = db.prepare(
    "INSERT INTO file_undo (path, session_id, content, bom, ending, effective_ending, pre_image_mixed, hashes, result_content, snapshot_hash, transaction_id, raw_pre, anchor_generation, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(session_id, path) DO UPDATE SET session_id = excluded.session_id, content = excluded.content, bom = excluded.bom, ending = excluded.ending, effective_ending = excluded.effective_ending, pre_image_mixed = excluded.pre_image_mixed, hashes = excluded.hashes, result_content = excluded.result_content, snapshot_hash = excluded.snapshot_hash, transaction_id = excluded.transaction_id, raw_pre = excluded.raw_pre, anchor_generation = excluded.anchor_generation, updated_at = excluded.updated_at",
  );
  const undoGetStmt = db.prepare(
    "SELECT content, bom, ending, effective_ending, pre_image_mixed, hashes, result_content, snapshot_hash, transaction_id, raw_pre, anchor_generation, session_id FROM file_undo WHERE session_id = ? AND path = ?",
  );
  const undoDelStmt = db.prepare("DELETE FROM file_undo WHERE session_id = ? AND path = ?");
  const undoDelPathStmt = db.prepare("DELETE FROM file_undo WHERE path = ?");
  const undoGetTransactionStmt = db.prepare(
    "SELECT path, content, bom, ending, effective_ending, pre_image_mixed, hashes, result_content, snapshot_hash, transaction_id, raw_pre, anchor_generation, session_id FROM file_undo WHERE transaction_id = ? AND session_id = ? ORDER BY path",
  );
  const undoDelTransactionStmt = db.prepare(
    "DELETE FROM file_undo WHERE transaction_id = ? AND session_id = ?",
  );
  const undoGetTransactionRowsStmt = db.prepare(
    "SELECT path, content, bom, ending, effective_ending, pre_image_mixed, hashes, result_content, snapshot_hash, transaction_id, raw_pre, anchor_generation, session_id FROM file_undo WHERE transaction_id = ? ORDER BY path",
  );
  const undoDelTransactionRowsStmt = db.prepare("DELETE FROM file_undo WHERE transaction_id = ?");
  const intentUpsertStmt = db.prepare(
    "INSERT INTO cut_intent (txn_id, target_path, direction, created_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(txn_id) DO UPDATE SET target_path = excluded.target_path, direction = excluded.direction, created_at = excluded.created_at",
  );
  const intentListStmt = db.prepare(
    "SELECT txn_id, target_path, direction FROM cut_intent ORDER BY created_at",
  );
  const intentDelStmt = db.prepare("DELETE FROM cut_intent WHERE txn_id = ?");
  return {
    undoUpsert: (
      path,
      sessionId,
      content,
      bom,
      ending,
      effectiveEnding,
      preImageMixed,
      hashes,
      resultContent,
      snapshotHash,
      transactionId,
      rawPre,
      anchorGeneration,
      updatedAt,
    ) => {
      withBusyRetry(() => {
        undoUpsertStmt.run(
          path,
          sessionId,
          content,
          bom,
          ending,
          effectiveEnding,
          preImageMixed,
          hashes,
          resultContent,
          snapshotHash,
          transactionId,
          rawPre,
          anchorGeneration,
          updatedAt,
        );
      });
    },
    undoGet: (sessionKey, path) =>
      undoGetStmt.get(sessionKey, path) as Record<string, unknown> | undefined,
    undoDelete: (sessionKey, path) => {
      withBusyRetry(() => {
        undoDelStmt.run(sessionKey, path);
      });
    },
    undoDeletePath: (path) => {
      withBusyRetry(() => {
        undoDelPathStmt.run(path);
      });
    },
    undoGetTransaction: (transactionId, sessionKey) =>
      // SAFETY: node:sqlite returns untyped rows; every consumer re-reads them via parseUndoRow
      withBusyRetry(() =>
        undoGetTransactionStmt.all(transactionId, sessionKey),
      ) as unknown as Record<string, unknown>[],
    undoDeleteTransaction: (transactionId, sessionKey) => {
      withBusyRetry(() => {
        undoDelTransactionStmt.run(transactionId, sessionKey);
      });
    },
    undoGetTransactionRows: (transactionId) =>
      // SAFETY: node:sqlite returns untyped rows; every consumer re-reads them via parseUndoRow
      withBusyRetry(() => undoGetTransactionRowsStmt.all(transactionId)) as unknown as Record<
        string,
        unknown
      >[],
    undoDeleteTransactionRows: (transactionId) => {
      withBusyRetry(() => {
        undoDelTransactionRowsStmt.run(transactionId);
      });
    },
    intentUpsert: (txnId, targetPath, direction, createdAt) => {
      withBusyRetry(() => {
        intentUpsertStmt.run(txnId, targetPath, direction, createdAt);
      });
    },
    intentList: () =>
      // SAFETY: node:sqlite returns untyped rows; the intent row shape is fixed by CUT_INTENT_DDL
      withBusyRetry(() => intentListStmt.all()) as unknown as {
        txn_id: string;
        target_path: string;
        direction: string | null;
      }[],
    intentDelete: (txnId) => {
      withBusyRetry(() => {
        intentDelStmt.run(txnId);
      });
    },
  };
}

onStoreOpen((db) => {
  ensureFileUndoSchema(db);
});

function parseUndoRow(row: Record<string, unknown> | undefined): UndoRecord | undefined {
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.hashes as string);
    if (!isValidHashList(parsed)) return undefined;
    const sessionId = row.session_id;
    return {
      content: row.content as string,
      bom: row.bom as string,
      ending: row.ending as string,
      effectiveEnding: (row.effective_ending as string | null) ?? null,
      preImageMixed: (row.pre_image_mixed as number | null) ?? null,
      hashes: parsed as string[],
      resultContent: row.result_content as string,
      snapshotHash: (row.snapshot_hash as string | null) ?? null,
      transactionId: (row.transaction_id as string | null) ?? null,
      rawPre: (row.raw_pre as string | null) ?? null,
      anchorGeneration: (row.anchor_generation as number | null) ?? 0,
      ...(typeof sessionId === "string" ? { sessionId } : {}),
    };
  } catch {
    return undefined;
  }
}

export function upsertUndo(
  store: HashStore,
  path: string,
  entry: UndoRecord,
  sessionKey: string,
): void {
  undoStmts(store.db).undoUpsert(
    path,
    sessionKey,
    entry.content,
    entry.bom,
    entry.ending,
    entry.effectiveEnding ?? entry.ending,
    entry.preImageMixed === 1 ? 1 : 0,
    JSON.stringify(entry.hashes),
    entry.resultContent,
    entry.snapshotHash ?? null,
    entry.transactionId ?? null,
    entry.rawPre ?? null,
    // Ref: docs/.archive_adrs/0031-file-scoped-anchors-residual-and-generation-discipline.md
    entry.anchorGeneration ?? ANCHOR_GENERATION,
    Date.now(),
  );
}

/**
 * The calling session's undo entry for `path`, or `undefined` when it owns none. The key selects the
 * row: a peer session's entry, and a legacy `(NULL, path)` row, read as no history. A row whose
 * hashes payload does not parse is deleted on the way out — its owner cannot act on it either.
 */
export function getUndoEntry(
  store: HashStore,
  path: string,
  sessionKey: string,
): UndoRecord | undefined {
  const row = undoStmts(store.db).undoGet(sessionKey, path);
  const parsed = parseUndoRow(row);
  if (!parsed) {
    if (row) undoStmts(store.db).undoDelete(sessionKey, path);
    return undefined;
  }
  return parsed;
}
/**
 * (ticket-04b §4) Every undo row of one correlated cut transaction owned by `sessionKey`, ordered by
 * path. A peer session's member is not addressable here: a cut belongs to the session that made it
 * (ADR-0021). A row whose hashes payload is corrupt is skipped defensively — the caller fails closed
 * on a short set.
 */
export function getUndoTransaction(
  store: HashStore,
  transactionId: string,
  sessionKey: string,
): (UndoRecord & { path: string })[] {
  return parseUndoRows(undoStmts(store.db).undoGetTransaction(transactionId, sessionKey));
}

/**
 * Crash recovery reads every row of the transaction, owner included: a half-applied cut must be
 * completed or rolled back by whichever session runs next, so repair is not an undo and takes no key.
 */
export function getUndoTransactionForRepair(
  store: HashStore,
  transactionId: string,
): (UndoRecord & { path: string })[] {
  return parseUndoRows(undoStmts(store.db).undoGetTransactionRows(transactionId));
}

function parseUndoRows(rows: Record<string, unknown>[]): (UndoRecord & { path: string })[] {
  const out: (UndoRecord & { path: string })[] = [];
  for (const row of rows) {
    const parsed = parseUndoRow(row);
    if (parsed !== undefined && typeof row.path === "string") {
      out.push({ ...parsed, path: row.path });
    }
  }
  return out;
}

/**
 * (04b-rem P2-1) Clear EVERY undo row of one transaction in a single statement. The correlated
 * revert must not clear rows per member as it goes: a mid-loop failure that left rows behind
 * degraded the retry into "No undo history" for the file already reverted. One clear lands only
 * after the last write committed, so a defeated revert keeps the whole row set for repair.
 */
export function deleteUndoTransaction(
  store: HashStore,
  transactionId: string,
  sessionKey: string,
): void {
  undoStmts(store.db).undoDeleteTransaction(transactionId, sessionKey);
}

export function deleteUndoTransactionForRepair(store: HashStore, transactionId: string): void {
  undoStmts(store.db).undoDeleteTransactionRows(transactionId);
}

/** (ticket-04b §2) The durable intent record: written BEFORE the first rename of a cut. */
export function writeCutIntent(
  store: HashStore,
  txnId: string,
  targetPath: string,
  direction: CutIntentDirection = null,
): void {
  undoStmts(store.db).intentUpsert(txnId, targetPath, direction, Date.now());
}

export function listCutIntents(store: HashStore): CutIntent[] {
  return undoStmts(store.db)
    .intentList()
    .map((row) => ({
      txnId: row.txn_id,
      targetPath: row.target_path,
      direction: row.direction === "revert" ? ("revert" as const) : null,
    }));
}

export function deleteCutIntent(store: HashStore, txnId: string): void {
  undoStmts(store.db).intentDelete(txnId);
}

/** Delete the calling session's entry for `path`; a peer session's row is not addressable here. */
export function deleteUndo(store: HashStore, path: string, sessionKey: string): void {
  undoStmts(store.db).undoDelete(sessionKey, path);
}

/**
 * Delete EVERY session's undo row for `path`. This is the purge seam, not an undo: the store janitor
 * and the session-start prune act on a path that no longer exists, so no session is in scope.
 */
export function deleteUndoForPath(store: HashStore, path: string): void {
  undoStmts(store.db).undoDeletePath(path);
}

export async function readUndo(path: string, sessionKey: string): Promise<UndoRecord | undefined> {
  const store = await loadHashStore();
  return getUndoEntry(store, path, sessionKey);
}

export async function writeUndo(
  path: string,
  entry: UndoRecord,
  sessionKey: string,
): Promise<void> {
  const store = await loadHashStore();
  upsertUndo(store, path, entry, sessionKey);
}

export async function removeUndo(path: string, sessionKey: string): Promise<void> {
  const store = await loadHashStore();
  deleteUndo(store, path, sessionKey);
}

export async function saveCutIntent(
  txnId: string,
  targetPath: string,
  direction: CutIntentDirection = null,
): Promise<void> {
  const store = await loadHashStore();
  writeCutIntent(store, txnId, targetPath, direction);
}

export async function dropCutIntent(txnId: string): Promise<void> {
  const store = await loadHashStore();
  deleteCutIntent(store, txnId);
}

export async function listCutIntentsAsync(): Promise<CutIntent[]> {
  const store = await loadHashStore();
  return listCutIntents(store);
}

/** (04b-rem P2-1) The async mirror of `deleteUndoTransaction` for the undo domain. */
export async function clearUndoTransaction(txnId: string, sessionKey: string): Promise<void> {
  const store = await loadHashStore();
  deleteUndoTransaction(store, txnId, sessionKey);
}

export async function readUndoTransaction(
  txnId: string,
  sessionKey: string,
): Promise<(UndoRecord & { path: string })[]> {
  const store = await loadHashStore();
  return getUndoTransaction(store, txnId, sessionKey);
}
