/**
 * SAFETY: #451 — the guarded SQLite handle/statement wrappers are cached once per handle/statement
 * (stable identity across accesses), resolve the LIVE prototype method per call so prototype-patching
 * tracers still observe guarded calls, and pass own-property `vi.spyOn` doubles through untouched.
 * The live-patch and own-spy cases are parameterized across ALL guarded methods (handle
 * `prepare`/`exec`; statement `get`/`all`/`run`/`iterate`) so a per-method guard regression
 * cannot hide behind coverage of only one method.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { getWritableTempRoot } from "../support/fixtures";

type AnyFn = (...args: unknown[]) => unknown;
type StmtMethod = "get" | "all" | "run" | "iterate";
type DbMethod = "prepare" | "exec";

const STMT_METHODS: StmtMethod[] = ["get", "all", "run", "iterate"];
const DB_METHODS: DbMethod[] = ["prepare", "exec"];

function dbView(db: DatabaseSync): Record<DbMethod, AnyFn> {
  return db as unknown as Record<DbMethod, AnyFn>;
}

function stmtView(stmt: StatementSync): Record<StmtMethod, AnyFn> {
  return stmt as unknown as Record<StmtMethod, AnyFn>;
}

function probeStatement(db: DatabaseSync, method: StmtMethod): StatementSync {
  return method === "run"
    ? db.prepare("INSERT INTO probe451 (payload) VALUES (?)")
    : db.prepare("SELECT 1 AS one");
}

function callStatement(fn: AnyFn, method: StmtMethod, runValue: string): unknown {
  if (method === "run") return fn(runValue);
  if (method === "iterate") return [...(fn() as Iterable<unknown>)];
  return fn();
}

function expectStatementResult(method: StmtMethod, result: unknown): void {
  if (method === "run") {
    expect(result).toMatchObject({ changes: 1 });
  } else if (method === "all" || method === "iterate") {
    expect(result).toEqual([{ one: 1 }]);
  } else {
    expect(result).toEqual({ one: 1 });
  }
}

async function withStoreDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await getWritableTempRoot(), "pi-guard-wrappers-"));
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", dir);
  try {
    await run(dir);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("guarded handle/statement wrapper caching (#451)", () => {
  it("returns stable cached wrappers per handle and per statement, and they still execute", async () => {
    await withStoreDir(async () => {
      const store = await loadHashStore();

      expect(store.db.prepare).toBe(store.db.prepare);
      expect(store.db.exec).toBe(store.db.exec);

      store.db.exec("CREATE TABLE probe451 (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
      const insert = store.db.prepare("INSERT INTO probe451 (payload) VALUES (?)");
      const select = store.db.prepare("SELECT payload FROM probe451 ORDER BY id");

      expect(select.get).toBe(select.get);
      expect(select.all).toBe(select.all);
      expect(select.run).toBe(select.run);
      expect(select.iterate).toBe(select.iterate);
      expect(insert.get).not.toBe(select.get);

      insert.run("one");
      insert.run("two");
      expect(select.get()).toEqual({ payload: "one" });
      expect(select.all()).toEqual([{ payload: "one" }, { payload: "two" }]);
      expect([...select.iterate()].map((row) => (row as { payload: string }).payload)).toEqual([
        "one",
        "two",
      ]);
    });
  });

  it("observes live prototype patches through wrappers captured before the patch, for every guarded method", async () => {
    await withStoreDir(async () => {
      const store = await loadHashStore();
      store.db.exec("CREATE TABLE probe451 (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");

      const dbProto = DatabaseSync.prototype as unknown as Record<DbMethod, AnyFn>;
      const stmtProto = StatementSync.prototype as unknown as Record<StmtMethod, AnyFn>;
      const dbOriginals: Record<DbMethod, AnyFn> = {
        prepare: dbProto.prepare,
        exec: dbProto.exec,
      };
      const stmtOriginals: Record<StmtMethod, AnyFn> = {
        get: stmtProto.get,
        all: stmtProto.all,
        run: stmtProto.run,
        iterate: stmtProto.iterate,
      };

      for (const method of DB_METHODS) {
        const captured = dbView(store.db)[method];
        const seen: string[] = [];
        dbProto[method] = function patched(this: unknown, ...args: unknown[]) {
          seen.push(method);
          return dbOriginals[method].apply(this, args);
        };
        try {
          if (method === "prepare") {
            const statement = captured("SELECT 2 AS two") as unknown as StatementSync;
            expect(statement.get()).toEqual({ two: 2 });
          } else {
            captured("CREATE TABLE livepatch451 (id INTEGER)");
          }
          expect(seen).toEqual([method]);
        } finally {
          dbProto[method] = dbOriginals[method];
        }
        if (method === "prepare") {
          expect((captured("SELECT 2 AS two") as unknown as StatementSync).get()).toEqual({
            two: 2,
          });
        } else {
          captured("CREATE TABLE livepatchafter451 (id INTEGER)");
        }
      }

      for (const method of STMT_METHODS) {
        const statement = probeStatement(store.db, method);
        const captured = stmtView(statement)[method];
        const seen: string[] = [];
        stmtProto[method] = function patched(this: unknown, ...args: unknown[]) {
          seen.push(method);
          return stmtOriginals[method].apply(this, args);
        };
        try {
          const result = callStatement(captured, method, `live-${method}`);
          expectStatementResult(method, result);
          expect(seen).toEqual([method]);
        } finally {
          stmtProto[method] = stmtOriginals[method];
        }
        expectStatementResult(method, callStatement(captured, method, `after-${method}`));
      }
    });
  });

  it("passes own-property spies on the handle and statement through, for every guarded method", async () => {
    await withStoreDir(async () => {
      const store = await loadHashStore();
      store.db.exec("CREATE TABLE probe451 (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");

      for (const method of DB_METHODS) {
        const view = dbView(store.db);
        const spy = vi.spyOn(view, method);
        try {
          expect(view[method]).toBe(view[method]);
          if (method === "prepare") {
            const statement = view.prepare("SELECT 3 AS three") as unknown as StatementSync;
            expect(statement.get()).toEqual({ three: 3 });
            expect(spy).toHaveBeenCalledTimes(1);
          } else {
            spy.mockImplementationOnce(() => {
              throw new Error("injected exec failure");
            });
            expect(() => view.exec("CREATE TABLE bad451 (id INTEGER)")).toThrow(
              "injected exec failure",
            );
            view.exec("CREATE TABLE spyexec451 (id INTEGER)");
            expect(spy).toHaveBeenCalledTimes(2);
          }
        } finally {
          spy.mockRestore();
        }
        if (method === "prepare") {
          expect((view.prepare("SELECT 3 AS three") as unknown as StatementSync).get()).toEqual({
            three: 3,
          });
        } else {
          view.exec("CREATE TABLE after451 (id INTEGER)");
        }
      }

      for (const method of STMT_METHODS) {
        const statement = probeStatement(store.db, method);
        const view = stmtView(statement);
        const spy = vi.spyOn(view, method);
        try {
          expect(view[method]).toBe(view[method]);
          expectStatementResult(method, callStatement(view[method], method, `spy-${method}`));
          expect(spy).toHaveBeenCalledTimes(1);
        } finally {
          spy.mockRestore();
        }
        expectStatementResult(method, callStatement(view[method], method, `after-${method}`));
      }
    });
  });
});
