/**
 * #455 — the snapshot-anchored compact served mirror: versioned one-time migration of legacy
 * JSON rows, dense binding to a committed snapshot, spans for partial mirrors, and displaced
 * retirement — all with exact dense-vs-row parity.
 */
import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, mkdir, rm } from "fs/promises";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { getServed, upsertServed, recordServes } from "../../src/served-session/index.js";
import {
  dedupServedAnchors,
  dedupServedAnchorsForTests,
  dedupTypedCapacity,
} from "../../src/served-session/mirror-codec.js";
import { createSessionHandle } from "../../src/served-session/session.js";
import { upsertSnapshot, snapshotHashFor } from "../../src/snapshot-store";
import { initHasher } from "../../src/hashline/hasher.js";
import { denseServeRows } from "../../src/serve-render.js";
import { SERVED_MAX_LINES, SERVED_TTL_MS, DENSE_MIRROR_REFRESH_MS } from "../../src/constants.js";
import { getWritableTempRoot } from "../support/fixtures";
import { snapshotLineageBlob } from "../support/lineage-fixture";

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

/** Length-preserving corruption: `lineCount * 16` bytes whose first record carries an out-of-alphabet anchor byte (0x01 at anchor offset 12) — validation must reject it where a wrong-length blob short-circuits. */
function forgeCorruptLineage(db: DatabaseSync, snapshotId: number, lineCount: number): void {
  const resolved = snapshotLineageBlob(db, snapshotId);
  if (resolved === null) throw new Error("missing lineage to forge");
  const forged = Uint8Array.from(resolved);
  expect(forged.byteLength).toBe(lineCount * 16);
  forged[12] = 0x01;
  db.prepare(
    "UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE snapshot_id = ?",
  ).run(forged, snapshotId);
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
        // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — the post-write hook is mirror-only: materialization already granted.
        contentHash: snapshotHashFor(content2),
        mirrorOnly: true,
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

  it("post-write mirror-only recordDiff grants no leases over a sparse pipeline grant", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/sparse-edit.ts";
      const sessionKey = "sparse-session";
      const content1 = "a\nb\nc\n";
      const hashes1 = ["AAAA", "BBBB", "CCCC"];
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content1),
          lineCount: 3,
          hashes: hashes1,
          content: content1,
        },
        {
          servedMirror: { sessionKey, denseHashes: hashes1, shape: { lineCount: 3, clearFrom: 0 } },
        },
      );
      const content2 = "a\nx\nc\n";
      const hashes2 = ["AAAA", "ZZZZ", "CCCC"];
      const hash2 = snapshotHashFor(content2);
      upsertSnapshot(
        store,
        { path, snapshotHash: hash2, lineCount: 3, hashes: hashes2, content: content2 },
        {
          retireLeases: true,
          leases: { sessionKey, rows: [{ position: 1, hash: "ZZZZ" }] },
          servedMirror: { sessionKey, denseHashes: hashes2, shape: { lineCount: 3, clearFrom: 0 } },
        },
      );
      const activeLeases = (): string[] =>
        (
          store.db
            .prepare(
              "SELECT anchor FROM served_leases WHERE session_id = ? AND file_path = ? AND retired_at IS NULL ORDER BY anchor",
            )
            .all(sessionKey, path) as Array<{ anchor: string }>
        ).map((row) => row.anchor);
      expect(activeLeases()).toEqual(["ZZZZ"]);
      const before = mirrorRow(store.db, sessionKey, path);
      expect(before?.mirror_mode).toBe("dense");
      const changes = totalChanges(store.db);
      const handle = createSessionHandle(sessionKey, path, store);
      await handle.recordDiff(denseServeRows(hashes2), {
        contentHash: hash2,
        mirrorOnly: true,
        resultLineCount: 3,
        firstChangedLine: 2,
        lastChangedLine: 2,
      });
      expect(totalChanges(store.db)).toBe(changes);
      expect(activeLeases()).toEqual(["ZZZZ"]);
      const after = mirrorRow(store.db, sessionKey, path);
      expect(after?.mirror_mode).toBe("dense");
      expect(after?.mirror_snapshot_hash).toBe(hash2);
      expect(after?.updated_at).toBe(before!.updated_at);
    });
  });

  it("keeps a dense mirror intact through a windowed partial read with zero writes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/windowed-dense.ts";
      const content = "a\nb\na\n";
      const hashes = ["AAAA", "BBBB", "AAAA"];
      const contentHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        { path, snapshotHash: contentHash, lineCount: 3, hashes, content },
        {
          servedMirror: {
            sessionKey: "window-session",
            denseHashes: hashes,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      const handle = createSessionHandle("window-session", path, store);
      expect(await handle.load()).toEqual([null, "BBBB", "AAAA"]);
      const before = mirrorRow(store.db, "window-session", path);
      const changes = totalChanges(store.db);
      await handle.recordEpoch({
        rows: [
          { position: 1, hash: "BBBB" },
          { position: 2, hash: "AAAA" },
        ],
        lineCount: 3,
        isFullRead: false,
        mirrorOnly: true,
      });
      expect(totalChanges(store.db)).toBe(changes);
      const after = mirrorRow(store.db, "window-session", path);
      expect(after?.mirror_mode).toBe("dense");
      expect(after?.hashes).toBeNull();
      expect(after?.mirror_snapshot_hash).toBe(contentHash);
      expect(after?.updated_at).toBe(before!.updated_at);
      expect(await handle.load()).toEqual([null, "BBBB", "AAAA"]);
    });
  });

  it("refreshes an aged unchanged dense mirror's updated_at only, inside the interval not at all", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/ttl-refresh.ts";
      const content = "a\nb\n";
      const hashes = ["AAAA", "BBBB"];
      const contentHash = snapshotHashFor(content);
      upsertSnapshot(store, { path, snapshotHash: contentHash, lineCount: 2, hashes, content });
      const handle = createSessionHandle("ttl-refresh-session", path, store);
      const rows = hashes.map((hash, position) => ({ position, hash }));
      await handle.recordEpoch({
        rows,
        fullReadHashes: hashes,
        contentHash,
        isFullRead: true,
        mirrorOnly: true,
      });
      expect(mirrorRow(store.db, "ttl-refresh-session", path)?.mirror_mode).toBe("dense");
      const age = (msAgo: number): void => {
        store.db
          .prepare(
            "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          )
          .run(Date.now() - msAgo, "ttl-refresh-session", path);
      };
      age(1_000);
      const freshStamp = mirrorRow(store.db, "ttl-refresh-session", path)!.updated_at;
      const changesFresh = totalChanges(store.db);
      await handle.recordEpoch({
        rows,
        fullReadHashes: hashes,
        contentHash,
        isFullRead: true,
        mirrorOnly: true,
      });
      expect(totalChanges(store.db)).toBe(changesFresh);
      expect(mirrorRow(store.db, "ttl-refresh-session", path)?.updated_at).toBe(freshStamp);
      age(DENSE_MIRROR_REFRESH_MS + 1_000);
      const staleStamp = mirrorRow(store.db, "ttl-refresh-session", path)!.updated_at;
      const changesStale = totalChanges(store.db);
      await handle.recordEpoch({
        rows,
        fullReadHashes: hashes,
        contentHash,
        isFullRead: true,
        mirrorOnly: true,
      });
      const refreshed = mirrorRow(store.db, "ttl-refresh-session", path)!;
      expect(refreshed.mirror_mode).toBe("dense");
      expect(refreshed.hashes).toBeNull();
      expect(refreshed.mirror_snapshot_hash).toBe(contentHash);
      expect(refreshed.updated_at).toBeGreaterThan(staleStamp);
      expect(totalChanges(store.db)).toBe(changesStale + 1);
    });
  });

  it("retires anchors displaced by a dense-to-dense rebind from packed lineage", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/dense-rebind.ts";
      const content1 = "a\nb\nc\n";
      const hashes1 = ["AAAA", "BBBB", "CCCC"];
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content1),
          lineCount: 3,
          hashes: hashes1,
          content: content1,
        },
        {
          servedMirror: {
            sessionKey: "rebind-session",
            denseHashes: hashes1,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      const content2 = "a\nx\nc\n";
      const hashes2 = ["AAAA", "ZZZZ", "CCCC"];
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content2),
          lineCount: 3,
          hashes: hashes2,
          content: content2,
        },
        {
          servedMirror: {
            sessionKey: "rebind-session",
            denseHashes: hashes2,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      const row = mirrorRow(store.db, "rebind-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.mirror_snapshot_hash).toBe(snapshotHashFor(content2));
      const blocked = await createSessionHandle("rebind-session", path, store).loadBlockedHashes();
      expect(blocked.has("BBBB")).toBe(true);
      expect(blocked.has("AAAA")).toBe(false);
      expect(blocked.has("ZZZZ")).toBe(false);
    });
  });

  it("fails closed on a corrupt bound lineage when re-binding dense, retiring no garbage", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/dense-corrupt-rebind.ts";
      const content1 = "a\nb\n";
      const hashes1 = ["AAAA", "BBBB"];
      const hash1 = snapshotHashFor(content1);
      upsertSnapshot(
        store,
        { path, snapshotHash: hash1, lineCount: 2, hashes: hashes1, content: content1 },
        {
          servedMirror: {
            sessionKey: "corrupt-rebind-session",
            denseHashes: hashes1,
            shape: { lineCount: 2, clearFrom: 0 },
          },
        },
      );
      const id1 = (
        store.db
          .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
          .get(path, hash1) as { snapshot_id: number }
      ).snapshot_id;
      forgeCorruptLineage(store.db, id1, 2);
      const content2 = "a\nx\n";
      const hashes2 = ["AAAA", "ZZZZ"];
      const hash2 = snapshotHashFor(content2);
      upsertSnapshot(
        store,
        { path, snapshotHash: hash2, lineCount: 2, hashes: hashes2, content: content2 },
        {
          servedMirror: {
            sessionKey: "corrupt-rebind-session",
            denseHashes: hashes2,
            shape: { lineCount: 2, clearFrom: 0 },
          },
        },
      );
      const row = mirrorRow(store.db, "corrupt-rebind-session", path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.mirror_snapshot_hash).toBe(hash2);
      const blocked = await createSessionHandle(
        "corrupt-rebind-session",
        path,
        store,
      ).loadBlockedHashes();
      expect(blocked.size).toBe(0);
      expect(getServed(store, "corrupt-rebind-session", path)).toEqual(hashes2);
    });
  });

  it("materialization over a detached dense binding preserves leases, blocked/epoch and retireAnchors", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/materialize-detached.ts";
      const sessionKey = "materialize-session";
      const content1 = "a\nb\nc\n";
      const hashes1 = ["AAAA", "BBBB", "CCCC"];
      const hash1 = snapshotHashFor(content1);
      upsertSnapshot(
        store,
        { path, snapshotHash: hash1, lineCount: 3, hashes: hashes1, content: content1 },
        {
          leases: { sessionKey, denseHashes: hashes1 },
          servedMirror: {
            sessionKey,
            denseHashes: hashes1,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      const activeLeases = (): string[] =>
        (
          store.db
            .prepare(
              "SELECT anchor FROM served_leases WHERE session_id = ? AND file_path = ? AND retired_at IS NULL ORDER BY anchor",
            )
            .all(sessionKey, path) as Array<{ anchor: string }>
        ).map((row) => row.anchor);
      expect(activeLeases()).toEqual(["AAAA", "BBBB", "CCCC"]);
      store.db
        .prepare(
          "UPDATE served_session_meta SET blocked_hashes = ?, epoch_id = 'epoch-1' WHERE session_id = ? AND file_path = ?",
        )
        .run(JSON.stringify(["BBBB"]), sessionKey, path);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — Detach the dense binding: the meta-only read inside the materialization must NOT drop (deleting the grant below, blocked/epoch, or retireAnchors).
      store.db
        .prepare(
          "UPDATE served_session_meta SET mirror_snapshot_id = mirror_snapshot_id + 999 WHERE session_id = ? AND file_path = ?",
        )
        .run(sessionKey, path);
      const content2 = "a\nx\nc\n";
      const hashes2 = ["AAAA", "ZZZZ", "CCCC"];
      const hash2 = snapshotHashFor(content2);
      upsertSnapshot(
        store,
        { path, snapshotHash: hash2, lineCount: 3, hashes: hashes2, content: content2 },
        {
          retireLeases: true,
          leases: { sessionKey, rows: [{ position: 1, hash: "ZZZZ" }] },
          servedMirror: {
            sessionKey,
            denseHashes: hashes2,
            shape: { lineCount: 3, clearFrom: 0 },
            retireAnchors: ["QQQQ"],
          },
        },
      );
      const row = mirrorRow(store.db, sessionKey, path);
      expect(row?.mirror_mode).toBe("dense");
      expect(row?.mirror_snapshot_hash).toBe(hash2);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — No mirror-without-leases commit: the sparse grant survives (BBBB retired as absent).
      expect(activeLeases()).toContain("ZZZZ");
      expect(activeLeases()).not.toContain("BBBB");
      const meta = store.db
        .prepare(
          "SELECT blocked_hashes, epoch_id FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get(sessionKey, path) as { blocked_hashes: string; epoch_id: string };
      expect(JSON.parse(meta.blocked_hashes)).toEqual(expect.arrayContaining(["BBBB", "QQQQ"]));
      expect(meta.epoch_id).toBe("epoch-1");
      expect(getServed(store, sessionKey, path)).toEqual(hashes2);
    });
  });

  it("partial recordEpoch with a content hash repairs leases after a corrupt-binding drop", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/partial-repair.ts";
      const sessionKey = "partial-repair-session";
      const content = "a\nb\na\n";
      const hashes = ["AAAA", "BBBB", "AAAA"];
      const contentHash = snapshotHashFor(content);
      upsertSnapshot(
        store,
        { path, snapshotHash: contentHash, lineCount: 3, hashes, content },
        {
          leases: { sessionKey, denseHashes: hashes },
          servedMirror: {
            sessionKey,
            denseHashes: hashes,
            shape: { lineCount: 3, clearFrom: 0 },
          },
        },
      );
      const activeLeases = (): string[] =>
        (
          store.db
            .prepare(
              "SELECT anchor FROM served_leases WHERE session_id = ? AND file_path = ? AND retired_at IS NULL ORDER BY anchor",
            )
            .all(sessionKey, path) as Array<{ anchor: string }>
        ).map((row) => row.anchor);
      expect(activeLeases()).toEqual(["AAAA", "BBBB"]);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — Detach the binding so recordEpoch's materializing read drops served state (leases included), exactly as a corrupt dense binding does on the read path.
      store.db
        .prepare(
          "UPDATE served_session_meta SET mirror_snapshot_id = mirror_snapshot_id + 999 WHERE session_id = ? AND file_path = ?",
        )
        .run(sessionKey, path);
      const handle = createSessionHandle(sessionKey, path, store);
      await handle.recordEpoch({
        rows: [{ position: 1, hash: "BBBB" }],
        lineCount: 3,
        contentHash,
        isFullRead: false,
        mirrorOnly: true,
      });
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — Repair-on-invalidated scope: only the served row's lease is restored.
      expect(activeLeases()).toEqual(["BBBB"]);
    });
  });

  it("refreshes aged unchanged spans and legacy mirrors' updated_at only; fresh ones stay zero-write", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/ttl-spans.ts";
      const rows = [
        { position: 0, hash: "AAAA" },
        { position: 1, hash: "BBBB" },
      ];
      recordServes(store, "spans-session", path, rows);
      const spansRow = mirrorRow(store.db, "spans-session", path);
      expect(spansRow?.mirror_mode).toBe("spans");
      const age = (sessionKey: string, p: string, msAgo: number): void => {
        store.db
          .prepare(
            "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
          )
          .run(Date.now() - msAgo, sessionKey, p);
      };
      const handle = createSessionHandle("spans-session", path, store);
      age("spans-session", path, 1_000);
      const freshStamp = mirrorRow(store.db, "spans-session", path)!.updated_at;
      const changesFresh = totalChanges(store.db);
      await handle.recordEpoch({ rows, isFullRead: false });
      expect(totalChanges(store.db)).toBe(changesFresh);
      expect(mirrorRow(store.db, "spans-session", path)?.updated_at).toBe(freshStamp);

      age("spans-session", path, DENSE_MIRROR_REFRESH_MS + 1_000);
      const staleStamp = mirrorRow(store.db, "spans-session", path)!.updated_at;
      const changesStale = totalChanges(store.db);
      await handle.recordEpoch({ rows, isFullRead: false });
      const refreshed = mirrorRow(store.db, "spans-session", path)!;
      expect(refreshed.mirror_mode).toBe("spans");
      expect(refreshed.hashes).toBe(spansRow!.hashes);
      expect(refreshed.updated_at).toBeGreaterThan(staleStamp);
      expect(totalChanges(store.db)).toBe(changesStale + 1);

      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — Legacy (pre-#455 JSON payload, mirror_mode NULL) row: same refresh, payload untouched.
      const legacyPath = "/ttl-legacy.ts";
      const legacyPayload = JSON.stringify(["AAAA", null, "CCCC"]);
      store.db
        .prepare(
          "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(
          "legacy-session",
          legacyPath,
          legacyPayload,
          Date.now() - DENSE_MIRROR_REFRESH_MS - 1_000,
        );
      const legacyStamp = mirrorRow(store.db, "legacy-session", legacyPath)!.updated_at;
      const legacyHandle = createSessionHandle("legacy-session", legacyPath, store);
      await legacyHandle.recordEpoch({
        rows: [{ position: 2, hash: "CCCC" }],
        isFullRead: false,
      });
      const legacyRow = mirrorRow(store.db, "legacy-session", legacyPath)!;
      expect(legacyRow.hashes).toBe(legacyPayload);
      expect(legacyRow.updated_at).toBeGreaterThan(legacyStamp);
    });
  });

  it("migrates a true pre-#455 store (no mirror_* columns) end-to-end on open", async () => {
    await withTempHome(async (dir) => {
      const dbPath = sqlitePath(dir);
      await mkdir(join(dir, ".local", "state", "pi-better-edit"), { recursive: true });
      const raw = new DatabaseSync(dbPath, { defensive: false } as any);
      raw.exec("PRAGMA user_version = 16");
      raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
      raw.prepare("INSERT INTO meta (key, value) VALUES ('version', '16')").run();
      raw.exec(
        "CREATE TABLE served_session_meta (" +
          "session_id TEXT NOT NULL, file_path TEXT NOT NULL, reported TEXT, outline_folds TEXT, " +
          "hashes TEXT, blocked_hashes TEXT, epoch_id TEXT, updated_at INTEGER NOT NULL, " +
          "PRIMARY KEY (session_id, file_path))",
      );
      raw
        .prepare(
          "INSERT INTO served_session_meta (session_id, file_path, hashes, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(
          "legacy-session",
          "/pre455.ts",
          JSON.stringify(["AAAA", ...Array(18).fill(null), "CCCC"]),
          Date.now(),
        );
      raw.close();
      const store = await loadHashStore();
      expect(getServed(store, "legacy-session", "/pre455.ts")).toEqual([
        "AAAA",
        ...Array(18).fill(null),
        "CCCC",
      ]);
      const row = mirrorRow(store.db, "legacy-session", "/pre455.ts");
      expect(row?.mirror_mode).toBe("spans");
      expect(JSON.parse(row!.hashes!)).toEqual({ len: 20, at: { "0": "AAAA", "19": "CCCC" } });
    });
  });
});

/** Independent Map-based oracle for dedupServedAnchors — written from the last-wins contract, not from the implementation's output. */
function referenceDedup(anchors: readonly string[]): (string | null)[] {
  const out: (string | null)[] = anchors.map(() => null);
  const last = new Map<string, number>();
  anchors.forEach((anchor, i) => {
    const previous = last.get(anchor);
    if (previous !== undefined) out[previous] = null;
    last.set(anchor, i);
    out[i] = anchor;
  });
  return out;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("dedupServedAnchors (#476 typed dedup table)", () => {
  const uniqueAnchors = (n: number): string[] => bigHashes(n);

  it("matches the oracle on empty and tiny inputs", () => {
    expect(dedupServedAnchors([])).toEqual(referenceDedup([]));
    expect(dedupServedAnchors(["AAAA"])).toEqual(["AAAA"]);
    expect(dedupServedAnchors(["AAAA", "BBBB"])).toEqual(["AAAA", "BBBB"]);
  });

  it("nulls earlier occurrences, keeping only the last (tiny/Map path)", () => {
    const anchors = ["AAAA", "BBBB", "AAAA", "CCCC", "BBBB", "AAAA"];
    expect(dedupServedAnchors(anchors)).toEqual([null, null, null, "CCCC", "BBBB", "AAAA"]);
    expect(dedupServedAnchors(anchors)).toEqual(referenceDedup(anchors));
    expect(dedupServedAnchorsForTests(anchors).path).toBe("map");
  });

  it("matches the oracle on unique anchors at/above the typed threshold", () => {
    for (const n of [63, 64, 65, 200, 4096]) {
      const anchors = uniqueAnchors(n);
      expect(dedupServedAnchors(anchors)).toEqual(referenceDedup(anchors));
      expect(dedupServedAnchors(anchors)).toEqual(anchors);
    }
  });

  it("matches the oracle on duplicates at/above the typed threshold", () => {
    const anchors = uniqueAnchors(300);
    anchors[10] = anchors[250]!;
    anchors[251] = anchors[250]!;
    anchors[299] = anchors[0]!;
    anchors[5] = anchors[0]!;
    const result = dedupServedAnchors(anchors);
    expect(result).toEqual(referenceDedup(anchors));
    expect(result[250]).toBeNull();
    expect(result[251]).toBe(anchors[251]);
    expect(result[0]).toBeNull();
    expect(result[299]).toBe(anchors[299]);
    expect(dedupServedAnchorsForTests(anchors).path).toBe("typed");
  });

  it("treats the packed word 0 (NUL anchor) as a valid typed key via the -1 empty sentinel", () => {
    const nul = "\0\0\0\0";
    const anchors = [nul, ...uniqueAnchors(70), nul, ...uniqueAnchors(40).map((a) => `${a}X`)];
    const typed = [nul, ...uniqueAnchors(70), nul];
    expect(dedupServedAnchors(typed)).toEqual(referenceDedup(typed));
    expect(dedupServedAnchors(typed)[0]).toBeNull();
    expect(dedupServedAnchors(typed)[typed.length - 1]).toBe(nul);
    expect(dedupServedAnchorsForTests(typed).path).toBe("typed");
    expect(dedupServedAnchors(anchors)).toEqual(referenceDedup(anchors));
  });

  it("falls back to Map for non-Latin1 anchors that would collide when packed with &0xFF (red-control)", () => {
    const high = "\u0100BCD";
    const low = "\0BCD";
    const anchors = [high, ...uniqueAnchors(80), low, high];
    const result = dedupServedAnchors(anchors);
    expect(result).toEqual(referenceDedup(anchors));
    expect(result[0]).toBeNull();
    expect(result[anchors.length - 2]).toBe(low);
    expect(result[anchors.length - 1]).toBe(high);
    expect(dedupServedAnchorsForTests(anchors).path).toBe("map");
  });

  it("falls back to Map for non-4-char anchors that would collide when sliced to 4 (red-control)", () => {
    const long = "ABCDE";
    const exact = "ABCD";
    const short = "ABC";
    const anchors = [long, exact, short, ...uniqueAnchors(80), long];
    const result = dedupServedAnchors(anchors);
    expect(result).toEqual(referenceDedup(anchors));
    expect(result[0]).toBeNull();
    expect(result[1]).toBe(exact);
    expect(result[2]).toBe(short);
    expect(dedupServedAnchorsForTests(anchors).path).toBe("map");
  });

  it("takes the typed path at the capacity bound and the Map path just above it (red-control)", () => {
    const atBound = uniqueAnchors(131072);
    expect(dedupServedAnchorsForTests(atBound).path).toBe("typed");
    expect(dedupServedAnchors(atBound)).toEqual(referenceDedup(atBound));
    const overBound = [...atBound, encodeAnchor(131072)];
    expect(overBound.length).toBe(131073);
    expect(dedupServedAnchorsForTests(overBound).path).toBe("map");
    expect(dedupServedAnchors(overBound)).toEqual(referenceDedup(overBound));
    const overDup = [...overBound];
    overDup[overDup.length - 1] = overDup[3]!;
    expect(dedupServedAnchors(overDup)).toEqual(referenceDedup(overDup));
    expect(dedupServedAnchors(overDup)[3]).toBeNull();
  });

  it("does not mutate its input", () => {
    const anchors = [...uniqueAnchors(100), "AAAA"];
    const snapshot = [...anchors];
    dedupServedAnchors(anchors);
    expect(anchors).toEqual(snapshot);
  });

  it("matches the oracle on seeded randomized cases (duplicates and malformed anchors)", () => {
    const malformed = ["", "ABC", "ABCDE", "\u0100BCD", "\0BCD", "éééé", "AAAA"];
    for (const seed of [1, 7, 42, 1337, 90210]) {
      const rand = mulberry32(seed);
      for (const n of [0, 1, 63, 64, 65, 257, 2000]) {
        const poolSize = 1 + Math.floor(rand() * 20);
        const pool: string[] = [];
        for (let i = 0; i < poolSize; i++) pool.push(encodeAnchor(Math.floor(rand() * 5000)));
        if (rand() < 0.7) pool.push(...malformed);
        const anchors: string[] = [];
        for (let i = 0; i < n; i++) anchors.push(pool[Math.floor(rand() * pool.length)]!);
        expect(dedupServedAnchors(anchors)).toEqual(referenceDedup(anchors));
        expect(dedupServedAnchors(anchors).length).toBe(anchors.length);
      }
    }
  });

  it("bounds typed capacity before growth so huge n cannot wrap the shift loop (red-control)", () => {
    expect(dedupTypedCapacity(536_870_913)).toBeUndefined();
    expect(dedupTypedCapacity(131_073)).toBeUndefined();
    expect(dedupTypedCapacity(131_072)).toBe(262_144);
    expect(dedupTypedCapacity(65_537)).toBe(262_144);
    expect(dedupTypedCapacity(64)).toBe(128);
    expect(dedupTypedCapacity(32)).toBe(64);
    expect(dedupTypedCapacity(33)).toBe(128);
  });
});
