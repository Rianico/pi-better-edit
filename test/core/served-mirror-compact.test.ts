/**
 * #455 — the snapshot-anchored compact served mirror: versioned one-time migration of legacy
 * JSON rows, dense binding to a committed snapshot, spans for partial mirrors, and displaced
 * retirement — all with exact dense-vs-row parity.
 */
import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { getServed, upsertServed, recordServes } from "../../src/served-session/index.js";
import { createSessionHandle } from "../../src/served-session/session.js";
import { upsertSnapshot, snapshotHashFor } from "../../src/snapshot-store";
import { initHasher } from "../../src/hashline/hasher";
import { getWritableTempRoot } from "../support/fixtures";

let tmpHome: string;
beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  tmpHome = await mkdtemp(join(await getWritableTempRoot(), "pi-mirror-compact-test-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run(tmpHome);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(tmpHome, { recursive: true, force: true });
  }
}

function sqlitePath(home: string): string {
  return join(home, ".local", "state", "pi-better-edit", "hash-store.sqlite");
}

interface MirrorRow {
  hashes: string | null;
  mirror_mode: string | null;
  mirror_snapshot_id: number | null;
  mirror_snapshot_hash: string | null;
}

function mirrorRow(db: DatabaseSync, sessionKey: string, path: string): MirrorRow | undefined {
  return db
    .prepare(
      "SELECT hashes, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash " +
        "FROM served_session_meta WHERE session_id = ? AND file_path = ?",
    )
    .get(sessionKey, path) as MirrorRow | undefined;
}

function totalChanges(db: DatabaseSync): number {
  const row = db.prepare("SELECT total_changes() AS n").get() as { n: number };
  return row.n;
}

describe("served mirror — compact forms (#455)", () => {
  it("binds a matching dense write to its snapshot: no payload, duplicate-resolved parity", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/dense-bound.ts";
      const content = "a\nb\na\n";
      const hashes = ["AAAA", "BBBB", "AAAA"];
      upsertSnapshot(
        store,
        { path, snapshotHash: snapshotHashFor(content), lineCount: 3, hashes, content },
        {
          servedMirror: {
            sessionKey: "dense-session",
            denseHashes: hashes,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      recordServes(
        store,
        "row-session",
        path,
        hashes.map((hash, position) => ({ position, hash })),
      );
      const row = mirrorRow(store.db, "dense-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.hashes).toBeNull();
      expect(row?.mirror_snapshot_id).not.toBeNull();
      expect(row?.mirror_snapshot_hash).toBe(snapshotHashFor(content));
      expect(getServed(store, "dense-session", path)).toEqual([null, "BBBB", "AAAA"]);
      expect(getServed(store, "dense-session", path)).toEqual(
        getServed(store, "row-session", path),
      );
    });
  });

  it("retires anchors displaced by a dense-bound write", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/dense-displaced.ts";
      const handle = createSessionHandle("sessionA", path, store);
      await handle.record([
        { position: 0, hash: "AAAA" },
        { position: 1, hash: "BBBB" },
        { position: 2, hash: "CCCC" },
      ]);
      const content = "a\nx\nc\n";
      const hashes = ["AAAA", "ZZZZ", "CCCC"];
      upsertSnapshot(
        store,
        { path, snapshotHash: snapshotHashFor(content), lineCount: 3, hashes, content },
        {
          servedMirror: {
            sessionKey: "sessionA",
            denseHashes: hashes,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      const row = mirrorRow(store.db, "sessionA", path);
      expect(row?.mirror_mode).toBe("dense");
      const blocked = await handle.loadBlockedHashes();
      expect(blocked.has("BBBB")).toBe(true);
      expect(blocked.has("AAAA")).toBe(false);
      expect(blocked.has("CCCC")).toBe(false);
      expect(await handle.load()).toEqual(hashes);
    });
  });

  it("keeps hint-mode interior unserved slots exact in spans form", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/hint.ts", [
        { position: 0, hash: "AAAA" },
        { position: 3, hash: "CCCC" },
      ]);
      const row = mirrorRow(store.db, "sessionA", "/hint.ts");
      expect(row?.mirror_mode).toBe("spans");
      expect(getServed(store, "sessionA", "/hint.ts")).toEqual(["AAAA", null, null, "CCCC"]);
    });
  });

  it("reads legacy JSON rows directly, with no mode column value", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      store.db
        .prepare(
          "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, updated_at) " +
            "VALUES (?, ?, ?, NULL, ?)",
        )
        .run("legacy-session", "/legacy.ts", JSON.stringify(["AAAA", null, "CCCC"]), Date.now());
      expect(getServed(store, "legacy-session", "/legacy.ts")).toEqual(["AAAA", null, "CCCC"]);
    });
  });

  it("stores a 30k dense mirror as one small bound row, not a JSON array", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/big.ts";
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      const encode = (index: number): string =>
        alphabet[Math.floor(index / 238328) % 62]! +
        alphabet[Math.floor(index / 3844) % 62]! +
        alphabet[Math.floor(index / 62) % 62]! +
        alphabet[index % 62]!;
      const hashes = Array.from({ length: 30000 }, (_, i) => encode(i));
      const content = Array.from({ length: 30000 }, (_, i) => `line${i}`).join("\n") + "\n";
      upsertSnapshot(
        store,
        { path, snapshotHash: snapshotHashFor(content), lineCount: 30000, hashes, content },
        {
          servedMirror: {
            sessionKey: "big-session",
            denseHashes: hashes,
            shape: { lineCount: 30000, clearFrom: 0 },
          },
        },
      );
      const row = mirrorRow(store.db, "big-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.hashes).toBeNull();
      const served = getServed(store, "big-session", path);
      expect(served).toHaveLength(30000);
      expect(served[0]).toBe(hashes[0]);
      expect(served[29999]).toBe(hashes[29999]);
    });
  });

  it("migrates legacy rows once on a stamp-due open; reopening performs zero writes", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const sparseLegacy = JSON.stringify(["AAAA", ...Array(18).fill(null), "CCCC"]);
      const denseLegacy = JSON.stringify(["AAAA", "BBBB", "CCCC", "DDDD", "EEEE", "FFFF"]);
      const insert = store.db.prepare(
        "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, updated_at) " +
          "VALUES (?, ?, ?, NULL, ?)",
      );
      insert.run("legacy-session", "/sparse.ts", sparseLegacy, Date.now());
      insert.run("legacy-session", "/dense.ts", denseLegacy, Date.now());
      shutdownHashStore();

      // SAFETY: downgrade the stamp to the pre-#455 version so the next open is stamp-due.
      const raw = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      raw.exec("PRAGMA user_version = 16");
      raw.prepare("UPDATE meta SET value = '16' WHERE key = 'version'").run();
      raw.prepare("DELETE FROM meta WHERE key = 'store_stamp'").run();
      raw.close();

      const upgraded = await loadHashStore();
      const sparseRow = mirrorRow(upgraded.db, "legacy-session", "/sparse.ts");
      expect(sparseRow?.mirror_mode).toBe("spans");
      expect(JSON.parse(sparseRow!.hashes!)).toEqual({
        len: 20,
        at: { "0": "AAAA", "19": "CCCC" },
      });
      expect(getServed(upgraded, "legacy-session", "/sparse.ts")).toEqual([
        "AAAA",
        ...Array(18).fill(null),
        "CCCC",
      ]);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — spans would be larger here, so this row stays legacy-readable.
      const denseRow = mirrorRow(upgraded.db, "legacy-session", "/dense.ts");
      expect(denseRow?.mirror_mode).toBeNull();
      expect(getServed(upgraded, "legacy-session", "/dense.ts")).toEqual([
        "AAAA",
        "BBBB",
        "CCCC",
        "DDDD",
        "EEEE",
        "FFFF",
      ]);
      shutdownHashStore();

      const reopened = await loadHashStore();
      expect(totalChanges(reopened.db)).toBe(0);
      expect(mirrorRow(reopened.db, "legacy-session", "/sparse.ts")?.mirror_mode).toBe("spans");
      expect(getServed(reopened, "legacy-session", "/sparse.ts")).toEqual([
        "AAAA",
        ...Array(18).fill(null),
        "CCCC",
      ]);
    });
  });
});
