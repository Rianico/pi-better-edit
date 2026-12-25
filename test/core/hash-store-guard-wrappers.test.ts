/**
 * SAFETY: #451 — the guarded SQLite handle/statement wrappers are cached once per handle/statement
 * (stable identity across accesses), resolve the LIVE prototype method per call so prototype-patching
 * tracers still observe guarded calls, and pass own-property `vi.spyOn` doubles through untouched.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { getWritableTempRoot } from "../support/fixtures";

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

  it("observes live prototype patches through wrappers captured before the patch", async () => {
    await withStoreDir(async () => {
      const store = await loadHashStore();
      const capturedPrepare = store.db.prepare;
      const statement = store.db.prepare("SELECT 1 AS one");
      const capturedGet = statement.get;

      const dbProto = DatabaseSync.prototype as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const stmtProto = StatementSync.prototype as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const originalPrepare = dbProto.prepare;
      const originalGet = stmtProto.get;
      const seen: string[] = [];
      dbProto.prepare = function patchedPrepare(this: unknown, ...args: unknown[]) {
        seen.push("prepare");
        return originalPrepare.apply(this, args);
      };
      stmtProto.get = function patchedGet(this: unknown, ...args: unknown[]) {
        seen.push("get");
        return originalGet.apply(this, args);
      };
      try {
        expect(capturedPrepare("SELECT 2 AS two").get()).toEqual({ two: 2 });
        expect(capturedGet()).toEqual({ one: 1 });
        expect(seen).toEqual(["prepare", "get", "get"]);
      } finally {
        dbProto.prepare = originalPrepare;
        stmtProto.get = originalGet;
      }
      expect(capturedGet()).toEqual({ one: 1 });
    });
  });

  it("passes own-property spies on the handle and statement through, with stable spy identity", async () => {
    await withStoreDir(async () => {
      const store = await loadHashStore();
      store.db.exec("CREATE TABLE probe451 (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");

      const originalExec = store.db.exec.bind(store.db);
      const execSpy = vi.spyOn(store.db, "exec").mockImplementation((sql: string) => {
        if (sql.includes("probe451")) throw new Error("injected exec failure");
        originalExec(sql);
      });
      try {
        expect(store.db.exec).toBe(store.db.exec);
        expect(() => store.db.exec("CREATE TABLE probe451 (id INTEGER)")).toThrow(
          "injected exec failure",
        );
        store.db.exec("CREATE TABLE other451 (id INTEGER)");
        expect(execSpy).toHaveBeenCalledTimes(2);
      } finally {
        execSpy.mockRestore();
      }
      store.db.exec("CREATE TABLE after451 (id INTEGER)");

      const statement = store.db.prepare("SELECT 1 AS one");
      const getSpy = vi.spyOn(statement, "get");
      try {
        expect(statement.get).toBe(statement.get);
        expect(statement.get()).toEqual({ one: 1 });
        expect(getSpy).toHaveBeenCalledTimes(1);
      } finally {
        getSpy.mockRestore();
      }
      expect(statement.get()).toEqual({ one: 1 });
    });
  });
});
