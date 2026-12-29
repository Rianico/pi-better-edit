/**
 * SAFETY: store-kernel/transaction — the ONE owner of transaction framing over a `DatabaseSync` handle:
 * join-or-begin `BEGIN IMMEDIATE`, owned-only COMMIT/ROLLBACK, rollback diagnostic logging, and
 * post-rollback invalidation hooks. Absorbs the per-site `isTransaction` casts and manual
 * post-rollback cache clears that answered the same three questions at every call site (#456).
 * Join-or-begin: a caller already in a transaction joins it — no nested BEGIN/COMMIT/ROLLBACK and
 * no hook fires for a joined frame; the outer owner rolls back through this seam and fires then.
 * Only an OWNED rollback fires hooks, after the rollback attempt (even a failed one, #456 round-4)
 * and never on COMMIT. A failed ROLLBACK is reported and never masks the original error.
 * `BEGIN IMMEDIATE` failures propagate before any frame exists, preserving busy-retry semantics.
 */
import type { DatabaseSync } from "node:sqlite";
import { reportDiagnostic } from "../diagnostics.js";

/**
 * The single `isTransaction` read in `src/`: node:sqlite exposes the flag at runtime although
 * `DatabaseSync`'s public type omits it. An absent flag reads as autocommit (not in a transaction).
 */
export function isInTransaction(db: DatabaseSync): boolean {
  // SAFETY: node:sqlite exposes `isTransaction` at runtime although DatabaseSync's public type omits it.
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

/** Called once after an owned transaction on `db` rolls back (including a failed ROLLBACK attempt). */
export type PostRollbackHook = (db: DatabaseSync) => void;

const postRollbackHooks = new WeakMap<DatabaseSync, Set<PostRollbackHook>>();

/**
 * Handles whose owned ROLLBACK failed while a transaction stayed open. Such a handle must
 * never be silently joined: the next `beginTransaction` either recovers it with a fresh
 * ROLLBACK (then begins owned) or throws. Cleared when the frame is settled by any rollback.
 */
const abandonedTransactions = new WeakSet<DatabaseSync>();

/**
 * Register `hook` to fire after every owned rollback on `db`. Registering the same function twice for
 * one handle is a no-op (Set semantics), so a domain module may register lazily on first cache use.
 * Returns an unregister function.
 */
export function registerPostRollbackHook(db: DatabaseSync, hook: PostRollbackHook): () => void {
  let hooks = postRollbackHooks.get(db);
  if (hooks === undefined) {
    hooks = new Set();
    postRollbackHooks.set(db, hooks);
  }
  hooks.add(hook);
  return () => {
    hooks.delete(hook);
  };
}

function firePostRollbackHooks(db: DatabaseSync): void {
  const hooks = postRollbackHooks.get(db);
  if (hooks === undefined) return;
  for (const hook of hooks) {
    try {
      hook(db);
    } catch (hookError: unknown) {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — a broken invalidation hook must never mask the original transaction error.
      reportDiagnostic("store-kernel", "[store-kernel] post-rollback hook failed:", hookError);
    }
  }
}

export interface TransactionOptions {
  /** Diagnostic scope for a failed ROLLBACK (defaults to `"store-kernel"`). */
  readonly scope?: string;
  /** Diagnostic message prefix for a failed ROLLBACK (defaults to the generic store-kernel wording). */
  readonly rollbackMessage?: string;
}

/**
 * A begun frame. When `owned` is false the caller joined an already-open transaction and
 * `commit`/`rollback` are no-ops — the outer owner frames the boundary. When owned, `rollback`
 * settles the frame exactly once: it attempts `ROLLBACK`, reports a failure, fires post-rollback
 * hooks (even after a failed ROLLBACK), and any later `rollback`/`commit` is a no-op.
 */
export interface OwnedTransaction {
  readonly owned: boolean;
  commit(): void;
  rollback(): void;
}

/**
 * Join-or-begin: opens `BEGIN IMMEDIATE` only when `db` is in autocommit, or when an abandoned
 * failed-rollback frame was recovered by a fresh ROLLBACK; otherwise joins the open transaction.
 * Recovery failure throws a non-busy invariant error so `withBusyRetry` cannot retry it into a
 * silent joined success — the handle must be discarded.
 */
export function beginTransaction(db: DatabaseSync, options?: TransactionOptions): OwnedTransaction {
  if (!isInTransaction(db)) {
    abandonedTransactions.delete(db);
  } else if (abandonedTransactions.has(db)) {
    try {
      db.exec("ROLLBACK");
    } catch (recoveryError: unknown) {
      reportDiagnostic(
        options?.scope ?? "store-kernel",
        options?.rollbackMessage ?? "[store-kernel] failed to recover abandoned transaction:",
        recoveryError,
      );
      throw new Error(
        "[store-kernel] abandoned transaction could not be recovered: recovery ROLLBACK failed; discard this DatabaseSync handle",
        { cause: recoveryError },
      );
    }
    abandonedTransactions.delete(db);
    firePostRollbackHooks(db);
  } else {
    return {
      owned: false,
      commit: () => {},
      rollback: () => {},
    };
  }
  db.exec("BEGIN IMMEDIATE");
  let settled = false;
  return {
    owned: true,
    commit() {
      if (settled) return;
      db.exec("COMMIT");
      settled = true;
    },
    rollback() {
      if (settled) return;
      settled = true;
      try {
        db.exec("ROLLBACK");
        abandonedTransactions.delete(db);
      } catch (rollbackError: unknown) {
        if (isInTransaction(db)) {
          abandonedTransactions.add(db);
        } else {
          abandonedTransactions.delete(db);
        }
        reportDiagnostic(
          options?.scope ?? "store-kernel",
          options?.rollbackMessage ?? "[store-kernel] failed to rollback transaction:",
          rollbackError,
        );
      }
      firePostRollbackHooks(db);
    },
  };
}

/**
 * Runs `fn` inside a join-or-begin `BEGIN IMMEDIATE ... COMMIT` frame on `db`. A joined frame runs
 * `fn` bare (errors propagate to the outer owner, which rolls back and fires hooks). An owned frame
 * rolls back on any throw — COMMIT failures included — then rethrows the original error unchanged.
 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T, options?: TransactionOptions): T {
  const tx = beginTransaction(db, options);
  try {
    const result = fn();
    tx.commit();
    return result;
  } catch (error) {
    tx.rollback();
    throw error;
  }
}
