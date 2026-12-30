import { writeFile } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureSnapshotTables, loadHashStore, type HashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { loadEditFile } from "../../src/mutation-engine/edit-source.js";
import { scanDrift } from "../../src/drift.js";
import {
  createSessionHandle,
  ensureServedSchema,
  upsertServed,
} from "../../src/served-session/index.js";
import { snapshotHashFor } from "../../src/snapshot-store";
import { TEST_SESSION_ID, withTempDir } from "../support/fixtures.js";

/** A store that shares nothing with the process-wide store `loadHashStore()` returns. */
function memoryStore(): HashStore {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.exec(
    "CREATE TABLE IF NOT EXISTS served_leases (" +
      "session_id TEXT NOT NULL, file_path TEXT NOT NULL, anchor TEXT NOT NULL, " +
      "line_id INTEGER NOT NULL, canon_hash TEXT NOT NULL, served_snapshot_hash TEXT NOT NULL, " +
      "served_line_number INTEGER NOT NULL, updated_at INTEGER NOT NULL, retired_at INTEGER, " +
      "PRIMARY KEY (session_id, file_path, anchor))",
  );
  ensureServedSchema(db);
  ensureSnapshotTables(db);
  return { db, engine: "node:sqlite" };
}

describe("split-store regression (C2)", () => {
  beforeAll(async () => {
    await initHasher();
  });

  it("loadEditFile serves rows from the injected store, not the process-wide store", async () => {
    await withTempDir("split-store-load-", async (cwd) => {
      await loadHashStore();
      await writeFile(join(cwd, "sample.ts"), "aaa\nbbb\nccc\n", "utf-8");
      const absolutePath = await realpath(join(cwd, "sample.ts"));

      const injected = memoryStore();
      const injectedServed = ["i111", "i222", "i333"];
      upsertServed(
        injected,
        TEST_SESSION_ID,
        absolutePath,
        injectedServed.map((hash, position) => ({ position, hash })),
      );

      const loaded = await loadEditFile({
        path: "sample.ts",
        cwd,
        sessionKey: TEST_SESSION_ID,
        store: injected,
      });

      expect(loaded.absolutePath).toBe(absolutePath);
      expect(loaded.served).toEqual(injectedServed);
    });
  });

  it("scanDrift records drift-reported keys in the injected store, not the process-wide store", async () => {
    await withTempDir("split-store-drift-", async (cwd) => {
      await loadHashStore();
      const path = join(cwd, "f.txt");
      const injected = memoryStore();
      const hashes = ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh"];
      upsertServed(
        injected,
        "s-split",
        path,
        hashes.map((hash, position) => ({ position, hash })),
      );

      const result = await scanDrift({
        sessionKey: "s-split",
        served: hashes,
        resultHashes: ["xxxx", "ffff", "gggg"],
        resultLines: ["X", "f", "g"],
        contentHash: snapshotHashFor("X\nf\ng"),
        range: {
          startLine: 1,
          endLine: 1,
          startHash: "xxxx",
          endHash: "xxxx",
          delta: 0,
        },
        path,
        store: injected,
      });

      expect(result).toBeDefined();
      expect(result!.rows.length).toBeGreaterThan(0);
      const injectedReported = await createSessionHandle("s-split", path, injected).driftReported();
      expect(injectedReported.size).toBeGreaterThan(0);
    });
  });
});
