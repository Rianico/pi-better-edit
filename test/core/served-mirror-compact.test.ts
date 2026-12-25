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
import { denseServeRows } from "../../src/served-session/serve-render.js";
import { SERVED_MAX_LINES, SERVED_TTL_MS } from "../../src/constants.js";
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
  updated_at: number;
}

function mirrorRow(db: DatabaseSync, sessionKey: string, path: string): MirrorRow | undefined {
  return db
    .prepare(
      "SELECT hashes, mirror_mode, mirror_snapshot_id, mirror_snapshot_hash, updated_at " +
        "FROM served_session_meta WHERE session_id = ? AND file_path = ?",
    )
    .get(sessionKey, path) as MirrorRow | undefined;
}

function totalChanges(db: DatabaseSync): number {
  const row = db.prepare("SELECT total_changes() AS n").get() as { n: number };
  return row.n;
}

const BIG_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function encodeAnchor(index: number): string {
  return (
    BIG_ALPHABET[Math.floor(index / 238328) % 62]! +
    BIG_ALPHABET[Math.floor(index / 3844) % 62]! +
    BIG_ALPHABET[Math.floor(index / 62) % 62]! +
    BIG_ALPHABET[index % 62]!
  );
}
function bigHashes(count: number): string[] {
  return Array.from({ length: count }, (_, i) => encodeAnchor(i));
}
function bigContent(count: number, changedIndex?: number): string {
  return (
    Array.from({ length: count }, (_, i) => (i === changedIndex ? `changed${i}` : `line${i}`)).join(
      "\n",
    ) + "\n"
  );
}
function downgradeStamp(home: string): void {
  const raw = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
  raw.exec("PRAGMA user_version = 16");
  raw.prepare("UPDATE meta SET value = '16' WHERE key = 'version'").run();
  raw.prepare("DELETE FROM meta WHERE key = 'store_stamp'").run();
  raw.close();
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
      expect(getServed(store, "big-session", path)).toEqual(hashes);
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
  it("migrates a legacy row to dense when a committed snapshot carries its lineage; a stamp-matching reopen leaves a reset legacy row legacy", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/migrate-dense.ts";
      const content = "a\nb\na\n";
      const hashes = ["AAAA", "BBBB", "AAAA"];
      upsertSnapshot(store, {
        path,
        snapshotHash: snapshotHashFor(content),
        lineCount: 3,
        hashes,
        content,
      });
      const legacy = JSON.stringify([null, "BBBB", "AAAA"]);
      store.db
        .prepare(
          "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, updated_at) " +
            "VALUES (?, ?, ?, NULL, ?)",
        )
        .run("legacy-session", path, legacy, Date.now());
      shutdownHashStore();
      downgradeStamp(home);

      const upgraded = await loadHashStore();
      const row = mirrorRow(upgraded.db, "legacy-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.hashes).toBeNull();
      expect(row?.mirror_snapshot_id).not.toBeNull();
      expect(row?.mirror_snapshot_hash).toBe(snapshotHashFor(content));
      expect(getServed(upgraded, "legacy-session", path)).toEqual([null, "BBBB", "AAAA"]);

      upgraded.db
        .prepare(
          "UPDATE served_session_meta SET hashes = ?, mirror_mode = NULL, " +
            "mirror_snapshot_id = NULL, mirror_snapshot_hash = NULL " +
            "WHERE session_id = ? AND file_path = ?",
        )
        .run(legacy, "legacy-session", path);
      shutdownHashStore();

      const reopened = await loadHashStore();
      expect(totalChanges(reopened.db)).toBe(0);
      expect(mirrorRow(reopened.db, "legacy-session", path)?.mirror_mode).toBeNull();
      expect(getServed(reopened, "legacy-session", path)).toEqual([null, "BBBB", "AAAA"]);
    });
  });

  it("binds a full read through recordEpoch to dense and does not rewrite an unchanged re-read", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/epoch-big.ts";
      const hashes = bigHashes(30000);
      const content = bigContent(30000);
      const contentHash = snapshotHashFor(content);
      upsertSnapshot(store, { path, snapshotHash: contentHash, lineCount: 30000, hashes, content });
      const handle = createSessionHandle("epoch-session", path, store);
      const rows = hashes.map((hash, position) => ({ position, hash }));
      await handle.recordEpoch({ rows, fullReadHashes: hashes, contentHash, isFullRead: true });
      const row = mirrorRow(store.db, "epoch-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.hashes).toBeNull();
      expect(row?.mirror_snapshot_hash).toBe(contentHash);
      const changes = totalChanges(store.db);
      const updatedAt = row!.updated_at;
      await handle.recordEpoch({ rows, fullReadHashes: hashes, contentHash, isFullRead: true });
      expect(totalChanges(store.db)).toBe(changes);
      expect(mirrorRow(store.db, "epoch-session", path)?.updated_at).toBe(updatedAt);
      expect(await handle.load()).toEqual(hashes);
    });
  });

  it("commits a single-line edit dense through materialization and the post-write hook writes nothing", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/edit-big.ts";
      const hashes1 = bigHashes(30000);
      const content1 = bigContent(30000);
      const hashes2 = [...hashes1];
      hashes2[15000] = encodeAnchor(30000);
      const content2 = bigContent(30000, 15000);
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content1),
          lineCount: 30000,
          hashes: hashes1,
          content: content1,
        },
        {
          leases: { sessionKey: "edit-session", denseHashes: hashes1 },
          servedMirror: {
            sessionKey: "edit-session",
            denseHashes: hashes1,
            shape: { lineCount: 30000, clearFrom: 0 },
          },
        },
      );
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content2),
          lineCount: 30000,
          hashes: hashes2,
          content: content2,
        },
        {
          retireLeases: true,
          leases: { sessionKey: "edit-session", denseHashes: hashes2 },
          servedMirror: {
            sessionKey: "edit-session",
            denseHashes: hashes2,
            shape: { lineCount: 30000, clearFrom: 0 },
          },
        },
      );
      const row = mirrorRow(store.db, "edit-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.hashes).toBeNull();
      expect(row?.mirror_snapshot_hash).toBe(snapshotHashFor(content2));
      expect(getServed(store, "edit-session", path)).toEqual(hashes2);

      const handle = createSessionHandle("edit-session", path, store);
      const changes = totalChanges(store.db);
      await handle.recordDiff(denseServeRows(hashes2), {
        contentHash: snapshotHashFor(content2),
        resultLineCount: 30000,
        firstChangedLine: 15001,
        lastChangedLine: 15001,
      });
      expect(totalChanges(store.db)).toBe(changes);
      const after = mirrorRow(store.db, "edit-session", path);
      expect(after?.mirror_mode).toBe("dense");
      expect(after?.updated_at).toBe(row!.updated_at);
    });
  });

  it("drops corrupt spans payloads instead of decoding them", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const insert = (sessionKey: string, path: string, payload: string): void => {
        store.db
          .prepare(
            "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, updated_at) " +
              "VALUES (?, ?, ?, 'spans', ?)",
          )
          .run(sessionKey, path, payload, Date.now());
      };
      const cases: Array<[string, string]> = [
        ["/over.ts", JSON.stringify({ len: SERVED_MAX_LINES + 1, at: { "0": "AAAA" } })],
        ["/key.ts", JSON.stringify({ len: 3, at: { "01": "AAAA" } })],
        ["/pos.ts", JSON.stringify({ len: 3, at: { "3": "AAAA" } })],
        ["/neg.ts", JSON.stringify({ len: 3, at: { "-1": "AAAA" } })],
      ];
      for (const [path, payload] of cases) {
        insert("corrupt-session", path, payload);
        expect(getServed(store, "corrupt-session", path)).toEqual([]);
        expect(mirrorRow(store.db, "corrupt-session", path)).toBeUndefined();
      }
    });
  });

  it("drops dense rows whose binding is missing, mismatched, corrupt or vacuumed", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/dense-neg.ts";
      const content = "a\nb\nc\n";
      const hashes = ["AAAA", "BBBB", "CCCC"];
      const hash = snapshotHashFor(content);
      upsertSnapshot(store, { path, snapshotHash: hash, lineCount: 3, hashes, content });
      const snapshotId = (
        store.db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
          .get(path, hash) as { snapshot_id: number }
      ).snapshot_id;
      const insertDense = (
        sessionKey: string,
        p: string,
        id: number | null,
        h: string | null,
      ): void => {
        store.db
          .prepare(
            "INSERT INTO served_session_meta (session_id, file_path, hashes, mirror_mode, " +
              "mirror_snapshot_id, mirror_snapshot_hash, updated_at) VALUES (?, ?, NULL, 'dense', ?, ?, ?)",
          )
          .run(sessionKey, p, id, h, Date.now());
      };
      insertDense("missing", path, null, null);
      expect(getServed(store, "missing", path)).toEqual([]);
      expect(mirrorRow(store.db, "missing", path)).toBeUndefined();

      insertDense("mismatch-id", path, snapshotId + 999, hash);
      expect(getServed(store, "mismatch-id", path)).toEqual([]);
      expect(mirrorRow(store.db, "mismatch-id", path)).toBeUndefined();

      insertDense("mismatch-hash", path, snapshotId, "bogus-hash");
      expect(getServed(store, "mismatch-hash", path)).toEqual([]);
      expect(mirrorRow(store.db, "mismatch-hash", path)).toBeUndefined();

      const corruptPath = "/dense-corrupt.ts";
      const corruptContent = "x\ny\n";
      const corruptHash = snapshotHashFor(corruptContent);
      upsertSnapshot(store, {
        path: corruptPath,
        snapshotHash: corruptHash,
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: corruptContent,
      });
      const corruptId = (
        store.db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
          .get(corruptPath, corruptHash) as { snapshot_id: number }
      ).snapshot_id;
      insertDense("corrupt", corruptPath, corruptId, corruptHash);
      store.db
        .prepare("UPDATE file_snapshots SET lineage = zeroblob(4) WHERE snapshot_id = ?")
        .run(corruptId);
      expect(getServed(store, "corrupt", corruptPath)).toEqual([]);
      expect(mirrorRow(store.db, "corrupt", corruptPath)).toBeUndefined();

      const vacuumPath = "/dense-vacuumed.ts";
      const vacuumContent = "x\ny\n";
      const vacuumHash = snapshotHashFor(vacuumContent + "v");
      upsertSnapshot(store, {
        path: vacuumPath,
        snapshotHash: vacuumHash,
        lineCount: 2,
        hashes: ["AAAA", "BBBB"],
        content: vacuumContent,
      });
      const vacuumId = (
        store.db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
          .get(vacuumPath, vacuumHash) as { snapshot_id: number }
      ).snapshot_id;
      insertDense("vacuumed", vacuumPath, vacuumId, vacuumHash);
      store.db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?").run(vacuumId);
      expect(getServed(store, "vacuumed", vacuumPath)).toEqual([]);
      expect(mirrorRow(store.db, "vacuumed", vacuumPath)).toBeUndefined();
    });
  });

  it("clears dense columns on the TTL prune", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/ttl-dense.ts";
      const content = "a\nb\n";
      const hashes = ["AAAA", "BBBB"];
      upsertSnapshot(
        store,
        { path, snapshotHash: snapshotHashFor(content), lineCount: 2, hashes, content },
        {
          servedMirror: {
            sessionKey: "ttl-session",
            denseHashes: hashes,
            shape: { lineCount: 2, clearFrom: 0 },
          },
        },
      );
      expect(mirrorRow(store.db, "ttl-session", path)?.mirror_mode).toBe("dense");
      shutdownHashStore();
      const raw = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      raw
        .prepare(
          "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
        )
        .run(Date.now() - SERVED_TTL_MS - 1000, "ttl-session", path);
      raw.close();

      const reopened = await loadHashStore();
      const row = mirrorRow(reopened.db, "ttl-session", path);
      expect(row?.hashes).toBeNull();
      expect(row?.mirror_mode).toBeNull();
      expect(row?.mirror_snapshot_id).toBeNull();
      expect(row?.mirror_snapshot_hash).toBeNull();
    });
  });
});
