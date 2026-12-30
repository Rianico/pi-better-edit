/**
 * Candidate 1 — store-kernel transaction seam: one owner for `isInTransaction`,
 * join-or-begin `BEGIN IMMEDIATE` framing, rollback diagnostic logging, and
 * post-rollback invalidation hooks (chunk-cache clearing registers there).
 */
import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { join } from "path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import {
  beginTransaction,
  isInTransaction,
  registerPostRollbackHook,
  withBusyRetry,
  withStore,
  withTransaction,
} from "../../src/store-kernel/index.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hasher.js";
import {
  assembleChunkedLineageBytes,
  chunkPackedLineageBytes,
  persistLineageChunks,
} from "../../src/snapshot-lineage.js";
import { fixtureLineageFromAnchors } from "../support/lineage-fixture.js";
import { getWritableTempRoot } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (v INTEGER)");
  return db;
}

function countRows(db: DatabaseSync): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;
}

function rowValues(db: DatabaseSync): number[] {
  return (db.prepare("SELECT v FROM t ORDER BY v").all() as { v: number }[]).map((r) => r.v);
}

function busyError(): Error {
  const error = new Error("database is locked") as Error & { errcode: number };
  error.errcode = 5;
  return error;
}

describe("store-kernel transaction seam", () => {
  it("isInTransaction is the single owner reflecting the runtime flag", () => {
    const db = memoryDb();
    try {
      expect(isInTransaction(db)).toBe(false);
      db.exec("BEGIN IMMEDIATE");
      expect(isInTransaction(db)).toBe(true);
      db.exec("ROLLBACK");
      expect(isInTransaction(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("(a) rollback of an owned transaction fires the registered post-rollback hook and undoes writes", () => {
    const db = memoryDb();
    const hook = vi.fn();
    try {
      registerPostRollbackHook(db, hook);
      expect(() =>
        withTransaction(db, () => {
          db.prepare("INSERT INTO t VALUES (1)").run();
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(hook).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledWith(db);
      expect(countRows(db)).toBe(0);
      expect(isInTransaction(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("(b) commit of an owned transaction does NOT fire the rollback hook", () => {
    const db = memoryDb();
    const hook = vi.fn();
    try {
      registerPostRollbackHook(db, hook);
      const result = withTransaction(db, () => {
        db.prepare("INSERT INTO t VALUES (1)").run();
        return "committed";
      });
      expect(result).toBe("committed");
      expect(hook).not.toHaveBeenCalled();
      expect(countRows(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it("(c) joining an already-active transaction issues no nested BEGIN/COMMIT/ROLLBACK and fires no hook on inner failure", () => {
    const db = memoryDb();
    const hook = vi.fn();
    try {
      registerPostRollbackHook(db, hook);
      db.exec("BEGIN IMMEDIATE");
      const execSpy = vi.spyOn(db, "exec");
      try {
        const inner = withTransaction(db, () => {
          db.prepare("INSERT INTO t VALUES (1)").run();
          return 42;
        });
        expect(inner).toBe(42);
        expect(() =>
          withTransaction(db, () => {
            throw new Error("inner-boom");
          }),
        ).toThrow("inner-boom");
        const framed = execSpy.mock.calls
          .map(([sql]) => String(sql).trim().toUpperCase())
          .filter((sql) => /^(BEGIN|COMMIT|ROLLBACK)/.test(sql));
        expect(framed).toEqual([]);
        expect(hook).not.toHaveBeenCalled();
        expect(isInTransaction(db)).toBe(true);
        expect(countRows(db)).toBe(1);
      } finally {
        execSpy.mockRestore();
        db.exec("ROLLBACK");
      }
      expect(hook).not.toHaveBeenCalled();
      expect(countRows(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("a failing ROLLBACK still fires hooks (after the rollback attempt) and preserves the original error", () => {
    const db = memoryDb();
    const hook = vi.fn();
    try {
      registerPostRollbackHook(db, hook);
      const origExec = db.exec.bind(db);
      const spy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
        if (sql === "ROLLBACK") throw new Error("injected rollback failure");
        origExec(sql);
      });
      try {
        expect(() =>
          withTransaction(db, () => {
            throw new Error("original-boom");
          }),
        ).toThrow("original-boom");
      } finally {
        spy.mockRestore();
      }
      expect(hook).toHaveBeenCalledTimes(1);
      expect(isInTransaction(db)).toBe(true);
      db.exec("ROLLBACK");
      expect(hook).toHaveBeenCalledTimes(1);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — manual settlement clears the abandoned state: the next frame is owned and commits.
      withTransaction(db, () => {
        db.prepare("INSERT INTO t VALUES (99)").run();
      });
      expect(hook).toHaveBeenCalledTimes(1);
      expect(rowValues(db)).toEqual([99]);
      expect(isInTransaction(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("a failed owned ROLLBACK is recovered before the next frame, which then commits owned", () => {
    const db = memoryDb();
    const hook = vi.fn();
    try {
      registerPostRollbackHook(db, hook);
      const origExec = db.exec.bind(db);
      let rollbackAttempts = 0;
      const spy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
        if (sql === "ROLLBACK") {
          rollbackAttempts += 1;
          if (rollbackAttempts === 1) throw busyError();
        }
        origExec(sql);
      });
      try {
        expect(() =>
          withTransaction(db, () => {
            db.prepare("INSERT INTO t VALUES (1)").run();
            throw new Error("first-boom");
          }),
        ).toThrow("first-boom");
        expect(isInTransaction(db)).toBe(true);
        expect(rowValues(db)).toEqual([1]);
        expect(hook).toHaveBeenCalledTimes(1);
        const result = withTransaction(db, () => {
          db.prepare("INSERT INTO t VALUES (2)").run();
          return "second-ok";
        });
        expect(result).toBe("second-ok");
      } finally {
        spy.mockRestore();
        if (isInTransaction(db)) db.exec("ROLLBACK");
      }
      expect(rollbackAttempts).toBe(2);
      expect(hook).toHaveBeenCalledTimes(2);
      expect(rowValues(db)).toEqual([2]);
      expect(isInTransaction(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("a failed owned ROLLBACK that cannot be recovered throws a clear invariant error, never a silent joined success", () => {
    const db = memoryDb();
    try {
      const origExec = db.exec.bind(db);
      let rollbackAttempts = 0;
      const spy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
        if (sql === "ROLLBACK") {
          rollbackAttempts += 1;
          throw busyError();
        }
        origExec(sql);
      });
      try {
        expect(() =>
          withTransaction(db, () => {
            db.prepare("INSERT INTO t VALUES (1)").run();
            throw new Error("first-boom");
          }),
        ).toThrow("first-boom");
        expect(isInTransaction(db)).toBe(true);
        let secondRan = false;
        expect(() =>
          withBusyRetry(
            () =>
              withTransaction(db, () => {
                secondRan = true;
                db.prepare("INSERT INTO t VALUES (2)").run();
              }),
            {
              maxAttempts: 3,
              timeoutMs: 0,
              backoffBaseMs: 1,
              backoffCapMs: 1,
              backoffJitterMs: 0,
              random: () => 0,
            },
          ),
        ).toThrow(/abandoned transaction could not be recovered/);
        expect(secondRan).toBe(false);
        expect(rollbackAttempts).toBe(2);
        expect(rowValues(db)).toEqual([1]);
        expect(isInTransaction(db)).toBe(true);
      } finally {
        spy.mockRestore();
        if (isInTransaction(db)) db.exec("ROLLBACK");
      }
      expect(isInTransaction(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("unregistering a hook stops it firing; beginTransaction handle rollbacks exactly once", () => {
    const db = memoryDb();
    const hook = vi.fn();
    try {
      const unregister = registerPostRollbackHook(db, hook);
      unregister();
      expect(() =>
        withTransaction(db, () => {
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(hook).not.toHaveBeenCalled();

      const live = vi.fn();
      registerPostRollbackHook(db, live);
      const tx = beginTransaction(db);
      expect(tx.owned).toBe(true);
      db.prepare("INSERT INTO t VALUES (1)").run();
      tx.rollback();
      tx.rollback();
      tx.commit();
      expect(live).toHaveBeenCalledTimes(1);
      expect(countRows(db)).toBe(0);
      expect(isInTransaction(db)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("post-rollback chunk-cache invalidation through the seam", () => {
  it("(a) an owned rollback via withTransaction/withStore clears the validated chunk cache (assemble re-fetches)", async () => {
    const home = await mkdtemp(join(await getWritableTempRoot(), "pi-txn-chunk-cache-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
    try {
      const store = await loadHashStore();
      const db = store.db;
      const hook = vi.fn();
      registerPostRollbackHook(db, hook);
      const count = 1200;
      const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      const hashesFor = (n: number) =>
        Array.from({ length: n }, (_, i) => {
          let x = i;
          let anchor = "";
          for (let pos = 0; pos < 4; pos++) {
            anchor += ALPHABET[x % 62];
            x = Math.floor(x / 62);
          }
          return anchor;
        });
      const packed = fixtureLineageFromAnchors(hashesFor(count), {
        lineIds: hashesFor(count).map((_, i) => i + 1),
      });
      const { manifest } = chunkPackedLineageBytes(packed);
      persistLineageChunks(db, packed);
      expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);

      const countFetches = () => {
        const fetched: number[] = [];
        const stmtProto = StatementSync.prototype as unknown as Record<
          string,
          (...args: never[]) => unknown
        >;
        const originalGet = stmtProto.get!;
        const originalAll = stmtProto.all!;
        stmtProto.get = function patchedGet(this: object, ...args: never[]) {
          const row = originalGet.apply(this, args as never[]) as { data?: Uint8Array } | undefined;
          if (row?.data instanceof Uint8Array) fetched.push(row.data.byteLength);
          return row;
        } as typeof originalGet;
        stmtProto.all = function patchedAll(this: object, ...args: never[]) {
          const rows = originalAll.apply(this, args as never[]) as { data?: Uint8Array }[];
          for (const row of rows)
            if (row?.data instanceof Uint8Array) fetched.push(row.data.byteLength);
          return rows;
        } as typeof originalAll;
        return {
          fetched,
          restore: () => {
            stmtProto.get = originalGet;
            stmtProto.all = originalAll;
          },
        };
      };

      const warm = countFetches();
      try {
        expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      } finally {
        warm.restore();
      }
      expect(warm.fetched).toEqual([]);
      expect(hook).not.toHaveBeenCalled();

      expect(() =>
        withTransaction(db, () => {
          throw new Error("seam-boom");
        }),
      ).toThrow("seam-boom");
      expect(hook).toHaveBeenCalledTimes(1);
      const afterRollback = countFetches();
      try {
        expect(assembleChunkedLineageBytes(db, manifest, count)).toEqual(packed);
      } finally {
        afterRollback.restore();
      }
      expect(afterRollback.fetched.length).toBeGreaterThan(0);

      expect(() =>
        withStore(() => {
          throw new Error("store-boom");
        }),
      ).toThrow("store-boom");
      expect(hook).toHaveBeenCalledTimes(2);
    } finally {
      shutdownHashStore();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
});
