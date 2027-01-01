import { describe, expect, it, vi, beforeAll } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { DatabaseSync } from "node:sqlite";

import {
  loadHashStore,
  shutdownHashStore,
  ensureSnapshotTables,
  ensureFileUndoSchema,
} from "../../src/hash-store";
import { readNormFile } from "../../src/file-reader.js";
import {
  getServed,
  upsertServed,
  recordServes,
  recordServesTruncated,
  getReported,
  addReported,
  clearReported,
  deleteServed,
  wipeServed,
  ensureServedSchema,
} from "../../src/served-session/index.js";
import { createSessionHandle, loadLease, loadLeases } from "../../src/served-session/session.js";
import {
  pruneMissing,
  upsertSnapshot,
  upsertSnapshotFor,
  getSnapshot,
  snapshotHashFor,
} from "../../src/snapshot-store";
import { upsertUndo, getUndoEntry } from "../../src/undo-store";
import { SERVED_TTL_MS } from "../../src/constants";
import { HASH_STORE_VERSION } from "../../src/store-kernel/index.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { canonDigest } from "../../src/hashline/canon-epoch.js";
import { getWritableTempRoot, materializedLineHashes } from "../support/fixtures";
import { snapshotLineageRowsByPathHash } from "../support/lineage-fixture";

const SESSION = "fixture-session";
let tmpHome: string;
beforeAll(async () => {
  await initHasher();
});

async function overwriteServedHashes(
  home: string,
  sessionKey: string,
  path: string,
  value: string | null,
): Promise<void> {
  const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
  db.prepare(
    "UPDATE served_session_meta SET hashes = ? WHERE session_id = ? AND file_path = ?",
  ).run(value, sessionKey, path);
  db.close();
}

describe("hash-store — served state (issue #2)", () => {
  it("round-trips served entries per file and position", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/a.ts", [
        { position: 0, hash: "abcc" },
        { position: 1, hash: "deff" },
        { position: 2, hash: "ghii" },
      ]);
      expect(getServed(store, "sessionA", "/a.ts")).toEqual(["abcc", "deff", "ghii"]);
    });
  });

  it("returns an empty record for a path with no served entries", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      expect(getServed(store, "sessionA", "/missing.ts")).toEqual([]);
    });
  });

  it("exposes interior gaps as never-served markers", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 2, hash: "deff" },
      ]);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["abcc", null, "deff"]);
    });
  });

  it("exposes leading gaps as never-served markers", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 3, hash: "abcc" }]);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual([null, null, null, "abcc"]);
    });
  });

  it("grows the record to the highest served position", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionA", "/p.ts", [{ position: 5, hash: "deff" }]);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual([
        "abcc",
        null,
        null,
        null,
        null,
        "deff",
      ]);
    });
  });

  it("overwrites a previously served position", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "deff" }]);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["deff"]);
    });
  });

  it("marks a served position as never-served with a null hash", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 1, hash: "deff" },
        { position: 2, hash: "ghii" },
      ]);
      upsertServed(store, "sessionA", "/p.ts", [{ position: 1, hash: null }]);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["abcc", null, "ghii"]);
    });
  });

  it("ignores an empty entries batch", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", []);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual([]);
    });
  });

  it("rejects an invalid hash without a partial write", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      expect(() =>
        upsertServed(store, "sessionA", "/p.ts", [
          { position: 0, hash: "abcc" },
          { position: 1, hash: "ZZZ" },
        ]),
      ).toThrow(/Invalid served hash/);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual([]);
    });
  });

  it("rejects a negative position without a partial write", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      expect(() =>
        upsertServed(store, "sessionA", "/p.ts", [{ position: -1, hash: "abcc" }]),
      ).toThrow(/Invalid served position/);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual([]);
    });
  });

  it("deletes the served record, its leases and its drift meta for a path", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const hashes = await materializedLineHashes("alpha\n", "/p.ts");
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: hashes[0]! }]);
      const { createSessionHandle: createHandle } =
        await import("../../src/served-session/session.js");
      await createHandle("sessionA", "/p.ts", store).recordLeases(
        [{ position: 0, hash: hashes[0]! }],
        snapshotHashFor("alpha\n"),
      );
      addReported(store, "sessionA", "/p.ts", [hashes[0]!]);
      expect(loadLease(store, "sessionA", "/p.ts", hashes[0]!)).toBeDefined();

      deleteServed(store, "sessionA", "/p.ts");

      expect(getServed(store, "sessionA", "/p.ts")).toEqual([]);
      expect(loadLeases(store, "sessionA", "/p.ts")).toEqual([]);
      expect(loadLease(store, "sessionA", "/p.ts", hashes[0]!)).toBeUndefined();
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set());
    });
  });

  it("keeps unrelated served records intact when upserting another path", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/a.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionA", "/b.ts", [
        { position: 0, hash: "deff" },
        { position: 1, hash: "ghii" },
      ]);
      expect(getServed(store, "sessionA", "/a.ts")).toEqual(["abcc"]);
      expect(getServed(store, "sessionA", "/b.ts")).toEqual(["deff", "ghii"]);
      deleteServed(store, "sessionA", "/a.ts");
      expect(getServed(store, "sessionA", "/b.ts")).toEqual(["deff", "ghii"]);
    });
  });

  it("survives a hash-store shutdown and reopen", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 2, hash: "deff" },
      ]);
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual(["abcc", null, "deff"]);
    });
  });
});

describe("hash-store — session isolation", () => {
  it("keeps two sessions' served records for the same path independent", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionB", "/p.ts", [{ position: 0, hash: "deff" }]);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["abcc"]);
      expect(getServed(store, "sessionB", "/p.ts")).toEqual(["deff"]);
    });
  });

  it("wipes only the targeted session's served records", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/a.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionB", "/a.ts", [{ position: 0, hash: "deff" }]);
      wipeServed(store, "sessionA");
      expect(getServed(store, "sessionA", "/a.ts")).toEqual([]);
      expect(getServed(store, "sessionB", "/a.ts")).toEqual(["deff"]);
    });
  });

  it("keeps reported drift sets per session", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/p.ts", ["abcc"]);
      addReported(store, "sessionB", "/p.ts", ["deff"]);
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set(["abcc"]));
      expect(getReported(store, "sessionB", "/p.ts")).toEqual(new Set(["deff"]));
    });
  });

  it("sees no served rows for a session that recorded nothing", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "abcc" }]);
      expect(getServed(store, "sessionB", "/p.ts")).toEqual([]);
    });
  });
});

describe("hash-store — served wipe", () => {
  it("removes all served records while keeping snapshots and undo", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/a.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionA", "/b.ts", [{ position: 1, hash: "deff" }]);
      upsertSnapshot(store, {
        path: "/a.ts",
        snapshotHash: snapshotHashFor("a\n"),
        lineCount: 1,
        hashes: ["abcc"],
        content: "a\n",
      });
      upsertUndo(
        store,
        "/u.ts",
        {
          content: "old",
          bom: "",
          ending: "\n",
          hashes: ["UVWW"],
          resultContent: "new",
        },
        SESSION,
      );

      wipeServed(store, "sessionA");

      expect(getServed(store, "sessionA", "/a.ts")).toEqual([]);
      expect(getServed(store, "sessionA", "/b.ts")).toEqual([]);
      expect(getSnapshot(store, "/a.ts", "a\n")).toEqual(["abcc"]);
      expect(getUndoEntry(store, "/u.ts", SESSION)).toBeDefined();
    });
  });
});

describe("served mirror — served_session_meta exposure facts (ticket #307)", () => {
  it("creates no bare served table", async () => {
    await withTempHome(async (home) => {
      await loadHashStore();
      shutdownHashStore();
      const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name);
      db.close();

      expect(tables).not.toContain("served");
      expect(tables).toContain("served_session_meta");
    });
  });

  it("stores the mirror in compact spans form in served_session_meta.hashes (#455)", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 2, hash: "deff" },
      ]);

      const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const row = db
        .prepare(
          "SELECT hashes, mirror_mode FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get("sessionA", "/p.ts") as
        | { hashes: string | null; mirror_mode: string | null }
        | undefined;
      db.close();

      expect(row?.mirror_mode).toBe("spans");
      expect(JSON.parse(row!.hashes!)).toEqual({ len: 3, at: { "0": "abcc", "2": "deff" } });
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["abcc", null, "deff"]);
    });
  });

  it("round-trips mirror-only rows exactly and grants no lease", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      recordServes(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 3, hash: "deff" },
      ]);

      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["abcc", null, null, "deff"]);
      expect(loadLeases(store, "sessionA", "/p.ts")).toEqual([]);
    });
  });
});

describe("served mirror — dense hash writes", () => {
  it("matches row patches for duplicate anchors, nulls and shaped tails", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/dense-mirror.ts";
      const content = "a\n";
      const snapshotHash = snapshotHashFor(content);
      const seed = [
        { position: 0, hash: "AAAA" },
        { position: 1, hash: "BBBB" },
        { position: 2, hash: "CCCC" },
        { position: 3, hash: "DDDD" },
        { position: 4, hash: "EEEE" },
      ];
      upsertServed(store, "row-session", path, seed);
      upsertServed(store, "dense-session", path, seed);
      const hashes = ["BBBB", "ZZZZ"];
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash,
          lineCount: 1,
          hashes: ["BBBB"],
          content,
        },
        {
          servedMirror: {
            sessionKey: "row-session",
            rows: hashes.map((hash, position) => ({ position, hash })),
            shape: { lineCount: 5, clearFrom: 4 },
          },
        },
      );
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(`${content}b`),
          lineCount: 2,
          hashes: ["BBBB", "CCCC"],
          content: `${content}b`,
        },
        {
          servedMirror: {
            sessionKey: "dense-session",
            denseHashes: hashes,
            shape: { lineCount: 5, clearFrom: 4 },
          },
        },
      );
      expect(getServed(store, "dense-session", path)).toEqual(["BBBB", "ZZZZ", "CCCC", "DDDD"]);
      expect(getServed(store, "dense-session", path)).toEqual(
        getServed(store, "row-session", path),
      );
    });
  });

  it("stores dense writes as the same JSON array with duplicate anchors resolved", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/dense-json.ts";
      const content = "a\n";
      upsertServed(store, "row-session", path, [{ position: 0, hash: "AAAA" }]);
      upsertServed(store, "dense-session", path, [{ position: 0, hash: "AAAA" }]);
      const hashes = ["CCCC", "DDDD", "CCCC"];
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content),
          lineCount: 1,
          hashes: ["CCCC"],
          content,
        },
        {
          servedMirror: {
            sessionKey: "row-session",
            rows: hashes.map((hash, position) => ({ position, hash })),
          },
        },
      );
      upsertSnapshot(
        store,
        {
          path,
          snapshotHash: snapshotHashFor(content),
          lineCount: 1,
          hashes: ["CCCC"],
          content,
        },
        {
          servedMirror: {
            sessionKey: "dense-session",
            denseHashes: hashes,
          },
        },
      );
      expect(getServed(store, "dense-session", path)).toEqual([null, "DDDD", "CCCC"]);
      expect(getServed(store, "dense-session", path)).toEqual(
        getServed(store, "row-session", path),
      );
      const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const row = db
        .prepare(
          "SELECT hashes, mirror_mode FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get("dense-session", path) as
        | { hashes: string | null; mirror_mode: string | null }
        | undefined;
      db.close();
      // SAFETY: the fixture's dense hashes do not match the committed snapshot lineage, so the
      // SAFETY: write cannot bind dense (#455) and falls back to lossless spans — same mirror.
      expect(row?.mirror_mode).toBe("spans");
      expect(JSON.parse(row!.hashes!)).toEqual({ len: 3, at: { "1": "DDDD", "2": "CCCC" } });
    });
  });
});

describe("hash-store — served mirror cache freshness", () => {
  it("sees a mirror written by another connection after a warm read and patches against it", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/cross-connection.ts";
      const sessionKey = "sessionA";
      upsertServed(store, sessionKey, path, [{ position: 0, hash: "AAAA" }]);
      const handle = createSessionHandle(sessionKey, path, store);
      expect(await handle.load()).toEqual(["AAAA"]);
      expect(await handle.loadCanonDigests()).toEqual([]);

      await overwriteServedHashes(home, sessionKey, path, JSON.stringify(["BBBB", null, "CCCC"]));

      expect(await handle.load()).toEqual(["BBBB", null, "CCCC"]);
      expect(getServed(store, sessionKey, path)).toEqual(["BBBB", null, "CCCC"]);
      upsertServed(store, sessionKey, path, [{ position: 1, hash: "DDDD" }]);
      expect(await handle.load()).toEqual(["BBBB", "DDDD", "CCCC"]);
    });
  });

  it("drops a row corrupted by another connection after a warm read", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/corrupt-warm.ts";
      const sessionKey = "sessionA";
      const hashes = await materializedLineHashes("alpha\n", path);
      const handle = createSessionHandle(sessionKey, path, store);
      await handle.recordLeases([{ position: 0, hash: hashes[0]! }], snapshotHashFor("alpha\n"));
      upsertServed(store, sessionKey, path, [{ position: 0, hash: hashes[0]! }]);
      addReported(store, sessionKey, path, [hashes[0]!]);
      expect(await handle.load()).toEqual([hashes[0]]);
      expect(await handle.loadCanonDigests()).toEqual([canonDigest("alpha")]);
      expect(loadLease(store, sessionKey, path, hashes[0]!)).toBeDefined();

      await overwriteServedHashes(home, sessionKey, path, "not json");

      expect(await handle.load()).toEqual([]);
      expect(getServed(store, sessionKey, path)).toEqual([]);
      expect(loadLeases(store, sessionKey, path)).toEqual([]);
      expect(getReported(store, sessionKey, path)).toEqual(new Set());
      const check = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS n FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get(sessionKey, path) as { n: number };
      check.close();
      expect(remaining.n).toBe(0);
    });
  });

  it("drops malformed hashes written after a warm read", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/invalid-warm.ts";
      const sessionKey = "sessionA";
      upsertServed(store, sessionKey, path, [{ position: 0, hash: "AAAA" }]);
      const handle = createSessionHandle(sessionKey, path, store);
      expect(await handle.load()).toEqual(["AAAA"]);

      await overwriteServedHashes(home, sessionKey, path, '["ZZ", "AAAA"]');

      expect(await handle.load()).toEqual([]);
      expect(getServed(store, sessionKey, path)).toEqual([]);
      const check = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS n FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get(sessionKey, path) as { n: number };
      check.close();
      expect(remaining.n).toBe(0);
    });
  });

  it("hands out independent arrays so caller mutation cannot poison a warm cache", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "AAAA" },
        { position: 2, hash: "BBBB" },
      ]);
      const handle = createSessionHandle("sessionA", "/p.ts", store);
      const first = await handle.load();
      first[0] = "CCCC";
      first.push("DDDD");
      expect(await handle.load()).toEqual(["AAAA", null, "BBBB"]);
      const fromStore = getServed(store, "sessionA", "/p.ts");
      fromStore.pop();
      expect(await handle.load()).toEqual(["AAAA", null, "BBBB"]);
    });
  });

  it("keeps duplicate anchors, null gaps and canon digests stable across warm reads", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const path = "/dup-mirror.ts";
      const sessionKey = "sessionA";
      const content = "alpha\nbravo\n";
      const hashes = await materializedLineHashes(content, path);
      const handle = createSessionHandle(sessionKey, path, store);
      upsertServed(
        store,
        sessionKey,
        path,
        hashes.map((hash, position) => ({ position, hash })),
      );
      await handle.recordLeases(
        hashes.map((hash, position) => ({ position, hash })),
        snapshotHashFor(content),
      );
      const duplicateMirror = [hashes[0]!, null, hashes[0]!, hashes[1]!];
      await overwriteServedHashes(home, sessionKey, path, JSON.stringify(duplicateMirror));
      const expectedDigests = [
        canonDigest("alpha"),
        null,
        canonDigest("alpha"),
        canonDigest("bravo"),
      ];

      expect(await handle.load()).toEqual(duplicateMirror);
      expect(await handle.loadCanonDigests()).toEqual(expectedDigests);
      expect(getServed(store, sessionKey, path)).toEqual(duplicateMirror);
      expect(await handle.load()).toEqual(duplicateMirror);
      expect(await handle.loadCanonDigests()).toEqual(expectedDigests);
    });
  });

  it("sees local metadata writes after a warm read without stale rows", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/local-mirror.ts";
      const handle = createSessionHandle("sessionA", path, store);
      upsertServed(store, "sessionA", path, [{ position: 0, hash: "AAAA" }]);
      expect(await handle.load()).toEqual(["AAAA"]);
      upsertServed(store, "sessionA", path, [{ position: 1, hash: "BBBB" }]);
      expect(await handle.load()).toEqual(["AAAA", "BBBB"]);
      recordServesTruncated(store, "sessionA", path, [{ position: 0, hash: "CCCC" }], 1);
      expect(await handle.load()).toEqual(["CCCC"]);
      deleteServed(store, "sessionA", path);
      expect(await handle.load()).toEqual([]);
      upsertServed(store, "sessionA", "/other.ts", [{ position: 0, hash: "DDDD" }]);
      expect(getServed(store, "sessionA", "/other.ts")).toEqual(["DDDD"]);
      wipeServed(store, "sessionA");
      expect(await createSessionHandle("sessionA", "/other.ts", store).load()).toEqual([]);
    });
  });
});
describe("hash-store — served corrupt row handling", () => {
  async function corruptServed(
    home: string,
    sessionKey: string,
    path: string,
    value: string,
  ): Promise<void> {
    const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
    db.prepare(
      "UPDATE served_session_meta SET hashes = ? WHERE session_id = ? AND file_path = ?",
    ).run(value, sessionKey, path);
    db.close();
  }

  it("treats a row with unparseable hashes as an empty record and deletes it", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "AAAA" }]);
      await corruptServed(home, "sessionA", "/p.ts", "not json");
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual([]);
      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS n FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get("sessionA", "/p.ts") as { n: number };
      check.close();
      expect(remaining.n).toBe(0);
    });
  });

  it("drops leases and drift meta when a corrupt served row is reset", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const hashes = await materializedLineHashes("alpha\n", "/p.ts");
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: hashes[0]! }]);
      const { createSessionHandle: createHandle } =
        await import("../../src/served-session/session.js");
      await createHandle("sessionA", "/p.ts", store).recordLeases(
        [{ position: 0, hash: hashes[0]! }],
        snapshotHashFor("alpha\n"),
      );
      addReported(store, "sessionA", "/p.ts", [hashes[0]!]);
      expect(loadLease(store, "sessionA", "/p.ts", hashes[0]!)).toBeDefined();

      await corruptServed(home, "sessionA", "/p.ts", "not json");
      shutdownHashStore();
      const reloaded = await loadHashStore();

      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual([]);
      expect(loadLeases(reloaded, "sessionA", "/p.ts")).toEqual([]);
      expect(getReported(reloaded, "sessionA", "/p.ts")).toEqual(new Set());
    });
  });

  it("treats a row with malformed hash strings as an empty record and deletes it", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "AAAA" }]);
      await corruptServed(home, "sessionA", "/p.ts", '["ZZ", "ZZZ", "a!b"]');
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual([]);
      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS n FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get("sessionA", "/p.ts") as { n: number };
      check.close();
      expect(remaining.n).toBe(0);
    });
  });

  it("treats a row with non-string entries as an empty record and deletes it", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "AAAA" }]);
      await corruptServed(home, "sessionA", "/p.ts", "[42]");
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual([]);
      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS n FROM served_session_meta WHERE session_id = ? AND file_path = ?",
        )
        .get("sessionA", "/p.ts") as { n: number };
      check.close();
      expect(remaining.n).toBe(0);
    });
  });
});

describe("hash-store — served schema versioning", () => {
  it("preserves served state alongside snapshots and undo when the stored version differs", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "XYZZ" }]);
      upsertSnapshot(store, {
        path: "/p.ts",
        snapshotHash: snapshotHashFor("x\n"),
        lineCount: 1,
        hashes: ["XYZZ"],
        content: "x\n",
      });
      upsertUndo(
        store,
        "/u.ts",
        {
          content: "old",
          bom: "",
          ending: "\n",
          hashes: ["UVWW"],
          resultContent: "new",
        },
        SESSION,
      );
      shutdownHashStore();

      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.prepare("UPDATE meta SET value = '999' WHERE key = 'version'").run();
      db.close();

      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).not.toEqual([]);
      expect(getSnapshot(reloaded, "/p.ts", "x\n")).toEqual(["XYZZ"]);
      expect(getUndoEntry(reloaded, "/u.ts", SESSION)).toMatchObject({ content: "old" });

      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const row = check.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string }
        | undefined;
      check.close();
      expect(row?.value).toBe(String(HASH_STORE_VERSION));
    });
  });

  it("creates the served_session_meta exposure columns without wiping snapshots or undo", async () => {
    await withTempHome(async (home) => {
      await mkdir(stateHome(home), { recursive: true });
      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      ensureSnapshotTables(db);
      ensureFileUndoSchema(db);
      db.exec(
        "INSERT INTO file_snapshots (snapshot_id, path, snapshot_hash, line_count, created_at) VALUES (1, '/p.ts', 'v1:x', 1, 1)",
      );
      db.exec(
        "INSERT INTO file_undo (path, content, bom, ending, hashes, result_content, updated_at) VALUES ('/u.ts', 'old', '', '\n', '[\"UVW\"]', 'new', 1)",
      );

      ensureServedSchema(db);

      const columns = (
        db.prepare("PRAGMA table_info(served_session_meta)").all() as { name: string }[]
      ).map((row) => row.name);
      const snapshots = db.prepare("SELECT COUNT(*) AS n FROM file_snapshots").get() as {
        n: number;
      };
      const undo = db.prepare("SELECT COUNT(*) AS n FROM file_undo").get() as { n: number };
      db.close();

      expect(columns).toEqual(
        expect.arrayContaining(["reported", "hashes", "blocked_hashes", "epoch_id"]),
      );
      expect(snapshots.n).toBe(1);
      expect(undo.n).toBe(1);
    });
  });

  it("tolerates a store stamped with an older version", async () => {
    await withTempHome(async (home) => {
      await mkdir(stateHome(home), { recursive: true });
      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.exec("INSERT INTO meta (key, value) VALUES ('version', '5')");
      db.close();
      const store = await loadHashStore();
      addReported(store, "sessionA", "/p.ts", ["abcc"]);
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set(["abcc"]));
    });
  });
});

describe("hash-store — served pruneMissing", () => {
  it("removes served records for files that no longer exist", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/gone.ts", [{ position: 0, hash: "ZZZZ" }]);
      await pruneMissing(store);
      expect(getServed(store, "sessionA", "/gone.ts")).toEqual([]);
    });
  });

  it("keeps served records for files that still exist", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");
      const store = await loadHashStore();
      upsertServed(store, "sessionA", existing, [{ position: 0, hash: "KEPP" }]);
      await pruneMissing(store);
      expect(getServed(store, "sessionA", existing)).toEqual(["KEPP"]);
    });
  });

  it("prunes served-only records for files with no snapshot or undo row", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/orphan.ts", [{ position: 0, hash: "ORGG" }]);
      await pruneMissing(store);
      expect(getServed(store, "sessionA", "/orphan.ts")).toEqual([]);
    });
  });

  it("prunes served records alongside snapshots and undo in one pass", async () => {
    await withTempHome(async (home) => {
      const existing = join(home, "keep.ts");
      await writeFile(existing, "keep\n", "utf-8");
      const store = await loadHashStore();
      upsertServed(store, "sessionA", existing, [{ position: 0, hash: "KEPP" }]);
      upsertServed(store, "sessionA", "/gone.ts", [{ position: 0, hash: "GONN" }]);
      upsertSnapshot(store, {
        path: existing,
        snapshotHash: snapshotHashFor("keep\n"),
        lineCount: 1,
        hashes: ["KEPP"],
        content: "keep\n",
      });
      upsertSnapshot(store, {
        path: "/gone.ts",
        snapshotHash: snapshotHashFor("gone\n"),
        lineCount: 1,
        hashes: ["GONN"],
        content: "gone\n",
      });
      upsertUndo(
        store,
        existing,
        {
          content: "old",
          bom: "",
          ending: "\n",
          hashes: ["KEPP"],
          resultContent: "new",
        },
        SESSION,
      );
      upsertUndo(
        store,
        "/gone.ts",
        {
          content: "old",
          bom: "",
          ending: "\n",
          hashes: ["GONN"],
          resultContent: "new",
        },
        SESSION,
      );
      await pruneMissing(store);

      expect(getServed(store, "sessionA", existing)).toEqual(["KEPP"]);
      expect(getServed(store, "sessionA", "/gone.ts")).toEqual([]);
      expect(getSnapshot(store, existing, "keep\n")).toEqual(["KEPP"]);
      expect(getSnapshot(store, "/gone.ts", "gone\n")).toBeUndefined();
      expect(getUndoEntry(store, existing, SESSION)).toBeDefined();
      expect(getUndoEntry(store, "/gone.ts", SESSION)).toBeUndefined();
    });
  });
});

describe("hash-store — reported drift set (issue #6)", () => {
  it("merges reported hashes per file", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/a.ts", ["abcc", "deff"]);
      addReported(store, "sessionA", "/a.ts", ["deff", "ghii"]);
      expect(getReported(store, "sessionA", "/a.ts")).toEqual(new Set(["abcc", "deff", "ghii"]));
    });
  });

  it("returns an empty set for a path with no reported data", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      expect(getReported(store, "sessionA", "/missing.ts")).toEqual(new Set());
    });
  });

  it("ignores malformed reported data", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/p.ts", ["abcc"]);
      const db = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      db.prepare(
        "UPDATE served_session_meta SET reported = 'not json' WHERE session_id = ? AND file_path = ?",
      ).run("sessionA", "/p.ts");
      db.close();
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set());
    });
  });

  it("clears the reported set for a path", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/p.ts", ["abcc"]);
      clearReported(store, "sessionA", "/p.ts");
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set());
    });
  });

  it("survives a hash-store shutdown and reopen", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/p.ts", ["abcc"]);
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(getReported(reloaded, "sessionA", "/p.ts")).toEqual(new Set(["abcc"]));
    });
  });

  it("is wiped alongside the served table for the same session", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/a.ts", ["abcc"]);
      addReported(store, "sessionB", "/a.ts", ["deff"]);
      wipeServed(store, "sessionA");
      expect(getReported(store, "sessionA", "/a.ts")).toEqual(new Set());
      expect(getReported(store, "sessionB", "/a.ts")).toEqual(new Set(["deff"]));
    });
  });

  it("is pruned when the file no longer exists", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/gone.ts", ["abcc"]);
      await pruneMissing(store);
      expect(getReported(store, "sessionA", "/gone.ts")).toEqual(new Set());
    });
  });
});

describe("hash-store — served TTL sweep (issue #17)", () => {
  async function ageServedRow(
    home: string,
    sessionKey: string,
    path: string,
    updatedAt: number,
  ): Promise<void> {
    const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
    db.prepare(
      "UPDATE served_session_meta SET updated_at = ? WHERE session_id = ? AND file_path = ?",
    ).run(updatedAt, sessionKey, path);
    db.close();
  }

  it("prunes served rows older than the TTL on store open", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 2, hash: "deff" },
      ]);
      shutdownHashStore();
      await ageServedRow(home, "sessionA", "/p.ts", Date.now() - SERVED_TTL_MS - 1000);
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual([]);
      const check = new DatabaseSync(sqlitePath(home), {
        defensive: false,
      } as any);
      const remaining = check
        .prepare(
          "SELECT COUNT(*) AS n FROM served_session_meta " +
            "WHERE session_id = ? AND file_path = ? AND hashes IS NOT NULL",
        )
        .get("sessionA", "/p.ts") as { n: number };
      check.close();
      expect(remaining.n).toBe(0);
    });
  });

  it("keeps a fresh served row across a close/reopen cycle so a pi -c continuation can verify against it", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "abcc" },
        { position: 2, hash: "deff" },
      ]);
      shutdownHashStore();
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual(["abcc", null, "deff"]);
    });
  });

  it("prunes an old row of one session while keeping another session's fresh row", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "abcc" }]);
      upsertServed(store, "sessionB", "/p.ts", [{ position: 0, hash: "deff" }]);
      shutdownHashStore();
      await ageServedRow(home, "sessionA", "/p.ts", Date.now() - SERVED_TTL_MS - 1000);
      const reloaded = await loadHashStore();
      expect(getServed(reloaded, "sessionA", "/p.ts")).toEqual([]);
      expect(getServed(reloaded, "sessionB", "/p.ts")).toEqual(["deff"]);
    });
  });
});

describe("hash-store — recordServesTruncated", () => {
  it("truncates the served array to the line count, dropping stale tail positions", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "aaaa" },
        { position: 1, hash: "bbbb" },
        { position: 2, hash: "cccc" },
        { position: 3, hash: "bbbb" },
        { position: 4, hash: "dddd" },
        { position: 5, hash: "eeee" },
        { position: 6, hash: "bbbb" },
        { position: 7, hash: "ffff" },
      ]);
      recordServesTruncated(
        store,
        "sessionA",
        "/p.ts",
        [
          { position: 0, hash: "bbbb" },
          { position: 1, hash: "dddd" },
          { position: 2, hash: "eeee" },
          { position: 3, hash: "bbbb" },
          { position: 4, hash: "ffff" },
        ],
        5,
        0,
      );
      expect(getServed(store, "sessionA", "/p.ts")).toEqual([null, "dddd", "eeee", "bbbb", "ffff"]);
    });
  });

  it("clears positions at/after the first changed line but keeps the unchanged prefix", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "aaaa" },
        { position: 1, hash: "bbbb" },
        { position: 2, hash: "cccc" },
        { position: 3, hash: "dddd" },
        { position: 4, hash: "eeee" },
      ]);
      recordServesTruncated(
        store,
        "sessionA",
        "/p.ts",
        [
          { position: 0, hash: "aaaa" },
          { position: 1, hash: "BETT" },
          { position: 2, hash: "cccc" },
        ],
        3,
        1,
      );
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["aaaa", "BETT", "cccc"]);
    });
  });

  it("truncates without clearing when clearFrom is omitted", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "aaaa" },
        { position: 1, hash: "bbbb" },
        { position: 2, hash: "cccc" },
        { position: 3, hash: "dddd" },
        { position: 4, hash: "eeee" },
      ]);
      recordServesTruncated(store, "sessionA", "/p.ts", [{ position: 0, hash: "xxxx" }], 3);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["xxxx", "bbbb", "cccc"]);
    });
  });

  it("ignores an empty rows batch and leaves the served array untouched", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "aaaa" },
        { position: 1, hash: "bbbb" },
      ]);
      recordServesTruncated(store, "sessionA", "/p.ts", [], 1);
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["aaaa", "bbbb"]);
    });
  });

  it("records through the async sibling recordTruncated on the handle", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [
        { position: 0, hash: "aaaa" },
        { position: 1, hash: "bbbb" },
        { position: 2, hash: "cccc" },
        { position: 3, hash: "dddd" },
      ]);
      const { createSessionHandle } = await import("../../src/served-session/session.js");
      await createSessionHandle("sessionA", "/p.ts").recordTruncated(
        [
          { position: 0, hash: "aaaa" },
          { position: 1, hash: "bbbb" },
        ],
        2,
        0,
      );
      expect(getServed(store, "sessionA", "/p.ts")).toEqual(["aaaa", "bbbb"]);
    });
  });
});

describe("served state — blocked-hashes epoch (ADR-0013, formerly tombstone)", () => {
  it("retires displaced hashes on record and keeps them per session", async () => {
    await withTempHome(async () => {
      const { createSessionHandle } = await import("../../src/served-session/session.js");
      const store = await loadHashStore();
      const handle = createSessionHandle("sessionA", "/p.ts", store);
      await handle.record([
        { position: 0, hash: "abcc" },
        { position: 1, hash: "deff" },
        { position: 2, hash: "ghii" },
      ]);
      await handle.record([{ position: 0, hash: "xyzz" }]);
      const blocked = await handle.loadBlockedHashes();
      expect(blocked.has("abcc")).toBe(true);
      expect(blocked.has("deff")).toBe(false);
      expect(blocked.has("ghii")).toBe(false);
      const other = createSessionHandle("sessionB", "/p.ts", store);
      expect(await other.loadBlockedHashes()).toEqual(new Set());
    });
  });

  it("recordEpoch full read clears the blocked hashes and persists snapshotId, never a canon", async () => {
    await withTempHome(async () => {
      const { createSessionHandle } = await import("../../src/served-session/session.js");
      const store = await loadHashStore();
      const h = createSessionHandle("sessionA", "/p.ts", store);
      await h.record([{ position: 0, hash: "aaaa" }]);
      await h.retire(["aaaa"]);
      expect(await h.loadBlockedHashes()).toEqual(new Set(["aaaa"]));
      await h.recordEpoch({
        rows: [
          { position: 0, hash: "bbbb" },
          { position: 1, hash: "cccc" },
        ],
        lineCount: 2,
        fullReadHashes: ["bbbb", "cccc"],
        snapshotId: "v2|/p.ts|1|2|3|4",
      });
      expect(await h.loadBlockedHashes()).toEqual(new Set());
      expect(await h.loadCanonDigests()).toEqual([]);
      expect(await h.loadEpochId()).toBe("v2|/p.ts|1|2|3|4");
    });
  });

  it("recordEpoch partial keeps the blocked hashes and leaves the epoch id pinned", async () => {
    await withTempHome(async () => {
      const { createSessionHandle } = await import("../../src/served-session/session.js");
      const store = await loadHashStore();
      const h = createSessionHandle("sessionA", "/p.ts", store);
      await h.recordEpoch({
        rows: [
          { position: 0, hash: "aaaa" },
          { position: 1, hash: "bbbb" },
        ],
        lineCount: 2,
        fullReadHashes: ["aaaa", "bbbb"],
        snapshotId: "snap-1",
        isFullRead: true,
      });
      await h.recordEpoch({
        rows: [{ position: 0, hash: "cccc" }],
        lineCount: 2,
        fullReadHashes: ["cccc", "bbbb"],
        snapshotId: "snap-2",
        isFullRead: false,
      });
      const blocked = await h.loadBlockedHashes();
      expect(blocked.has("aaaa")).toBe(true);
      expect(await h.loadEpochId()).toBe("snap-1");
    });
  });

  it("adds the exposure columns to served_session_meta on reopen, keeping other rows", async () => {
    await withTempHome(async () => {
      const { DatabaseSync } = await import("node:sqlite");
      const { hashStorePath } = await import("../../src/hash-store.js");
      const store1 = await loadHashStore();
      const { createSessionHandle: createH } = await import("../../src/served-session/session.js");
      const h1 = createH("sessionA", "/rebound.txt", store1);
      await h1.record([{ position: 0, hash: "AAAA" }]);
      addReported(store1, "sessionA", "/rebound.txt", ["AAAA"]);
      const dbPath = hashStorePath();
      const { shutdownHashStore } = await import("../../src/hash-store.js");
      shutdownHashStore();

      const db = new DatabaseSync(dbPath);
      db.exec("ALTER TABLE served_session_meta DROP COLUMN hashes");
      db.close();

      const { loadHashStore: load2 } = await import("../../src/hash-store.js");
      const store2 = await load2();
      const h2 = createH("sessionA", "/rebound.txt", store2);
      const columns = (
        store2.db.prepare("PRAGMA table_info(served_session_meta)").all() as { name: string }[]
      ).map((row) => row.name);

      expect(columns).toEqual(expect.arrayContaining(["hashes", "blocked_hashes", "epoch_id"]));
      expect(await h2.load()).toEqual([]);
      expect(await h2.loadBlockedHashes()).toEqual(new Set());
      expect(getReported(store2, "sessionA", "/rebound.txt")).toEqual(new Set(["AAAA"]));
    });
  });
});

describe("served_leases — universal lease granting (issue #81)", () => {
  const LEASE_PATH = "/lease.ts";
  const LEASE_CONTENT = "alpha\nbravo\ncharlie\n";

  async function seedLeases(
    store: Awaited<ReturnType<typeof loadHashStore>>,
    sessionKey = "sessionA",
  ): Promise<string[]> {
    const hashes = await materializedLineHashes(LEASE_CONTENT, LEASE_PATH);
    const { createSessionHandle: createHandle } =
      await import("../../src/served-session/session.js");
    await createHandle(sessionKey, LEASE_PATH, store).recordLeases(
      hashes.map((hash, position) => ({ position, hash })),
      snapshotHashFor(LEASE_CONTENT),
    );
    return hashes;
  }

  it("grants one active lease per served anchor from the lineage line_id", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const hashes = await seedLeases(store);

      const leases = loadLeases(store, "sessionA", LEASE_PATH);
      expect(leases.map((lease) => lease.anchor)).toEqual(hashes);
      expect(leases.map((lease) => lease.served_line_number)).toEqual([1, 2, 3]);
      expect(leases.map((lease) => lease.retired_at)).toEqual([null, null, null]);
      expect(new Set(leases.map((lease) => lease.line_id)).size).toBe(3);
      expect(leases[0]!.served_snapshot_hash).toBe(snapshotHashFor(LEASE_CONTENT));
      const lineage = snapshotLineageRowsByPathHash(
        store.db,
        LEASE_PATH,
        snapshotHashFor(LEASE_CONTENT),
      ).find((row) => row.anchor === hashes[0]!);
      expect(leases[0]!.line_id).toBe(lineage!.lineId);
      expect(leases[0]!.canon_hash).toBe(String(lineage!.canonHash));
    });
  });

  it("retires absent leases when re-adopting a cached snapshot (reversion/undo)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const original = "alpha\nbravo\n";
      const originalHashes = await materializedLineHashes(original, LEASE_PATH);
      const edited = "alpha\nbravo\ncharlie\n";
      const editedHashes = await materializedLineHashes(edited, LEASE_PATH);
      const { createSessionHandle: createHandle } =
        await import("../../src/served-session/session.js");
      await createHandle("sessionA", LEASE_PATH, store).recordLeases(
        editedHashes.map((hash, position) => ({ position, hash })),
        snapshotHashFor(edited),
      );
      expect(loadLeases(store, "sessionA", LEASE_PATH).every((l) => l.retired_at === null)).toBe(
        true,
      );

      await upsertSnapshotFor(
        {
          path: LEASE_PATH,
          snapshotHash: snapshotHashFor(original),
          lineCount: 2,
          hashes: originalHashes,
          content: original,
        },
        { retireLeases: true },
      );

      const leases = loadLeases(store, "sessionA", LEASE_PATH);
      expect(leases).toHaveLength(3);
      const adoptedLineage = new Set(
        snapshotLineageRowsByPathHash(store.db, LEASE_PATH, snapshotHashFor(original)).map(
          (row) => row.lineId,
        ),
      );
      expect(adoptedLineage.size).toBe(2);
      for (const lease of leases) {
        expect(lease.retired_at === null).toBe(adoptedLineage.has(lease.line_id));
      }
      const removed = leases.find((lease) => !adoptedLineage.has(lease.line_id));
      expect(removed!.retired_at).not.toBeNull();
      expect(
        leases
          .filter((lease) => lease.retired_at === null)
          .map((lease) => lease.line_id)
          .sort((a, b) => a - b),
      ).toEqual([...adoptedLineage].sort((a, b) => a - b));
    });
  });

  it("retires leases whose line_id is absent from a newly materialized snapshot", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      const filePath = join(home, "lease.ts");
      await writeFile(filePath, LEASE_CONTENT, "utf-8");
      const seeded = await readNormFile("lease.ts", home, { store });
      const { createSessionHandle: createHandle } =
        await import("../../src/served-session/session.js");
      await createHandle("sessionA", seeded.absolutePath, store).recordLeases(
        seeded.fileHashes.map((hash, position) => ({ position, hash })),
        snapshotHashFor(LEASE_CONTENT),
      );
      expect(
        loadLeases(store, "sessionA", seeded.absolutePath).every((l) => l.retired_at === null),
      ).toBe(true);

      const next = "alpha\ndelta\n";
      await writeFile(filePath, next, "utf-8");
      await readNormFile("lease.ts", home, { store });

      const leases = loadLeases(store, "sessionA", seeded.absolutePath);
      expect(leases).toHaveLength(3);
      const alphaLease = leases.find((lease) => lease.anchor === seeded.fileHashes[0]!);
      expect(alphaLease!.retired_at).toBeNull();
      const retiredAnchors = leases
        .filter((lease) => lease.retired_at !== null)
        .map((lease) => lease.anchor)
        .sort();
      expect(retiredAnchors).toEqual([seeded.fileHashes[1]!, seeded.fileHashes[2]!].sort());
    });
  });

  it("a working-buffer materialization with persist but no lease authority retires nothing", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await seedLeases(store);

      await materializedLineHashes("alpha\nbravo\ncharlie\ndelta\n", LEASE_PATH);

      const leases = loadLeases(store, "sessionA", LEASE_PATH);
      expect(leases).toHaveLength(3);
      expect(leases.every((lease) => lease.retired_at === null)).toBe(true);
    });
  });

  it("re-serving a relocated anchor upserts line_id + cleared retired_at", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await seedLeases(store);
      const before = loadLeases(store, "sessionA", LEASE_PATH).find(
        (lease) => lease.served_line_number === 3,
      )!;

      const drifted = "alpha\nbravo\ninserted\ncharlie\n";
      const driftedHashes = await materializedLineHashes(drifted, LEASE_PATH);
      const movedAnchor = driftedHashes[3]!;
      const { createSessionHandle: createHandle } =
        await import("../../src/served-session/session.js");
      await createHandle("sessionA", LEASE_PATH, store).recordLeases(
        [{ position: 3, hash: movedAnchor }],
        snapshotHashFor(drifted),
      );

      const rows = loadLeases(store, "sessionA", LEASE_PATH).filter(
        (lease) => lease.anchor === movedAnchor,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.retired_at).toBeNull();
      expect(rows[0]!.served_line_number).toBe(4);
      expect(rows[0]!.line_id).toBe(before.line_id);
      expect(rows[0]!.served_snapshot_hash).not.toBe(before.served_snapshot_hash);
    });
  });

  it("keeps leases isolated per session and path", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      await seedLeases(store, "sessionA");
      expect(loadLeases(store, "sessionB", LEASE_PATH)).toEqual([]);
      expect(loadLeases(store, "sessionA", "/other.ts")).toEqual([]);
      expect(loadLease(store, "sessionA", LEASE_PATH, "zzz")).toBeUndefined();
    });
  });

  it("writes no lease when the anchor has no committed lineage", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/unmaterialized.ts", [{ position: 0, hash: "abcc" }]);
      expect(loadLeases(store, "sessionA", "/unmaterialized.ts")).toEqual([]);
    });
  });
});

describe("served_session_meta — drift dedup storage (issue #81)", () => {
  it("persists the reported set in served_session_meta, not the legacy mirror", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      upsertServed(store, "sessionA", "/p.ts", [{ position: 0, hash: "abcc" }]);
      addReported(store, "sessionA", "/p.ts", ["abcc", "deff"]);
      addReported(store, "sessionB", "/p.ts", ["ghii"]);

      const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const rows = db
        .prepare(
          "SELECT session_id, reported FROM served_session_meta " +
            "WHERE file_path = ? ORDER BY session_id ASC",
        )
        .all("/p.ts") as { session_id: string; reported: string }[];
      db.close();

      expect(rows).toEqual([
        { session_id: "sessionA", reported: JSON.stringify(["abcc", "deff"]) },
        { session_id: "sessionB", reported: JSON.stringify(["ghii"]) },
      ]);
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set(["abcc", "deff"]));
      expect(getReported(store, "sessionB", "/p.ts")).toEqual(new Set(["ghii"]));
    });
  });

  it("clears reported without erasing the row's mirror", async () => {
    await withTempHome(async (home) => {
      const store = await loadHashStore();
      addReported(store, "sessionA", "/p.ts", ["abcc"]);

      const db = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const before = db
        .prepare("SELECT COUNT(*) AS n FROM served_session_meta WHERE file_path = ?")
        .get("/p.ts") as { n: number };
      db.close();
      expect(before.n).toBe(1);

      clearReported(store, "sessionA", "/p.ts");

      const reopened = new DatabaseSync(sqlitePath(home), { defensive: false } as any);
      const row = reopened
        .prepare("SELECT reported FROM served_session_meta WHERE session_id = ? AND file_path = ?")
        .get("sessionA", "/p.ts") as { reported: string | null } | undefined;
      reopened.close();

      expect(row?.reported).toBeNull();
      expect(getReported(store, "sessionA", "/p.ts")).toEqual(new Set());
    });
  });

  it("wipes leases and session meta for one session only", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = "alpha\nbravo\n";
      const hashes = await materializedLineHashes(content, "/w.ts");
      const { createSessionHandle: createHandle } =
        await import("../../src/served-session/session.js");
      for (const session of ["sessionA", "sessionB"]) {
        await createHandle(session, "/w.ts", store).recordLeases(
          hashes.map((hash, position) => ({ position, hash })),
          snapshotHashFor(content),
        );
        addReported(store, session, "/w.ts", [hashes[0]!]);
      }

      wipeServed(store, "sessionA");

      expect(loadLeases(store, "sessionA", "/w.ts")).toEqual([]);
      expect(getReported(store, "sessionA", "/w.ts")).toEqual(new Set());
      expect(loadLeases(store, "sessionB", "/w.ts")).toHaveLength(2);
      expect(getReported(store, "sessionB", "/w.ts")).toEqual(new Set([hashes[0]!]));
    });
  });

  it("prunes leases and session meta for paths that no longer exist", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const hashes = await materializedLineHashes("gone\n", "/gone.ts");
      upsertServed(store, "sessionA", "/gone.ts", [{ position: 0, hash: hashes[0]! }]);
      addReported(store, "sessionA", "/gone.ts", [hashes[0]!]);

      await pruneMissing(store);

      expect(loadLeases(store, "sessionA", "/gone.ts")).toEqual([]);
      expect(getReported(store, "sessionA", "/gone.ts")).toEqual(new Set());
    });
  });
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  tmpHome = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-served-test-"));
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

function stateHome(home: string): string {
  return join(home, ".local", "state", "pi-better-edit");
}

function sqlitePath(home: string): string {
  return join(stateHome(home), "hash-store.sqlite");
}
