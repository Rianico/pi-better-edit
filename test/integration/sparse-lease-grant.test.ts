import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "fs/promises";
import {
  withTempFile,
  setupIntegrationTest,
  getText,
  extractHash,
  anchorRows,
  materializedLineHashes,
  readDiagnostics,
} from "../support/fixtures";
import { snapshotLineageRowsByPathHash } from "../support/lineage-fixture";
import { loadHashStore } from "../../src/hash-store";
import { snapshotHashFor, upsertSnapshotFor } from "../../src/snapshot-store";
import {
  grantLeasesInTransaction,
  loadLeases,
  sessionKeyFor,
} from "../../src/served-session/session";
import { prepareSnapshotLineage } from "../../src/snapshot-lineage.js";
import { lineHashes } from "../../src/hashline/hash-identity.js";
import { SERVED_LEASE_REFRESH_INTERVAL_MS } from "../../src/constants";

describe("sparse lease grant (#395)", () => {
  it("unit: upserts only the granted rows and re-stamps the remaining active leases in place", async () => {
    const contentA = "l1\nl2\nl3\nl4\nl5\n";
    await withTempFile("sparse_unit.txt", contentA, async ({ path }) => {
      const sessionKey = "sparse-unit";
      const store = await loadHashStore();
      const hashesA = await materializedLineHashes(contentA, path);
      const hashA = snapshotHashFor(contentA);
      await upsertSnapshotFor({
        path,
        snapshotHash: hashA,
        lineCount: 5,
        hashes: hashesA,
        content: contentA,
      });

      grantLeasesInTransaction(
        store.db,
        sessionKey,
        path,
        [
          { position: 0, hash: hashesA[0]! },
          { position: 2, hash: hashesA[2]! },
        ],
        hashA,
      );
      const before = loadLeases(store, sessionKey, path);
      expect(before).toHaveLength(2);
      const line1Before = before.find((lease) => lease.anchor === hashesA[0])!;
      const line3Before = before.find((lease) => lease.anchor === hashesA[2])!;

      const contentB = "l1\nl2\nl3 edited\nl4\nl5\n";
      const hashesB = await lineHashes(contentB, path, { content: contentA, hashes: hashesA });
      const hashB = snapshotHashFor(contentB);
      await upsertSnapshotFor(
        {
          path,
          snapshotHash: hashB,
          lineCount: 5,
          hashes: hashesB,
          content: contentB,
          lineIds: [line1Before.line_id, null, null, null, null],
        },
        {
          retireLeases: true,
          leases: {
            sessionKey,
            rows: [{ position: 2, hash: hashesB[2]! }],
            refreshRemaining: true,
          },
        },
      );

      const after = loadLeases(store, sessionKey, path);
      const active = after.filter((lease) => lease.retired_at === null);
      for (const index of [1, 3, 4]) {
        expect(after.find((lease) => lease.anchor === hashesB[index])).toBeUndefined();
      }
      const changed = after.find((lease) => lease.anchor === hashesB[2])!;
      expect(changed).toBeDefined();
      expect(changed.retired_at).toBeNull();
      expect(changed.served_snapshot_hash).toBe(hashB);
      expect(changed.served_line_number).toBe(3);
      expect(changed.line_id).not.toBe(line3Before.line_id);
      expect(active).toHaveLength(2);
      const refreshed = after.find((lease) => lease.anchor === hashesB[0])!;
      expect(refreshed.line_id).toBe(line1Before.line_id);
      expect(refreshed.served_snapshot_hash).toBe(hashB);
      expect(refreshed.retired_at).toBeNull();
      expect(refreshed.updated_at).toBeGreaterThanOrEqual(line1Before.updated_at);
      const retiredOld = after.find((lease) => lease.anchor === hashesA[2])!;
      expect(retiredOld.retired_at).not.toBeNull();
    });
  });

  it("a committed edit grants leases only for its served diff rows and keeps the mirror dense", async () => {
    const fileContent =
      Array.from({ length: 20 }, (_, index) => `line_${index + 1}`).join("\n") + "\n";
    await withTempFile("sparse_edit.txt", fileContent, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const readRes = await readTool.execute(
        "r1",
        { file: "sparse_edit.txt", windows: [{ offset: 10, limit: 2 }] },
        undefined,
        undefined,
        ctx,
      );
      const rows = anchorRows(getText(readRes));
      const line10 = extractHash(rows[0]!);
      const line11 = extractHash(rows[1]!);

      const store = await loadHashStore();
      const sessionKey = sessionKeyFor(ctx);
      const before = loadLeases(store, sessionKey, path);
      expect(before.filter((lease) => lease.retired_at === null)).toHaveLength(2);
      const line11Before = before.find((lease) => lease.anchor === line11)!;

      const editRes = await editTool.execute(
        "e1",
        {
          file: "sparse_edit.txt",
          edits: [
            { at: "in-place", anchor_from: line10, anchor_to: line10, text: "line_10 edited" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(editRes)).toContain("Successfully edited");

      const editedContent = await readFile(path, "utf-8");
      expect(editedContent.split("\n")[9]).toBe("line_10 edited");
      const snapshotHash = snapshotHashFor(editedContent);
      const lineageRows = snapshotLineageRowsByPathHash(store.db, path, snapshotHash).map(
        (row) => ({ anchor: row.anchor, line_number: row.lineNumber }),
      );
      expect(lineageRows).toHaveLength(20);

      const after = loadLeases(store, sessionKey, path);
      const active = after.filter((lease) => lease.retired_at === null);
      expect(active).toHaveLength(3);
      const expectedAnchors = [9, 10, 11]
        .map((lineNumber) => lineageRows[lineNumber - 1]!.anchor)
        .sort();
      expect(active.map((lease) => lease.anchor).sort()).toEqual(expectedAnchors);
      const line11After = after.find((lease) => lease.anchor === line11)!;
      expect(line11After.line_id).toBe(line11Before.line_id);
      expect(line11After.served_snapshot_hash).toBe(snapshotHash);
      expect(line11After.retired_at).toBeNull();
      expect(after.find((lease) => lease.anchor === lineageRows[0]!.anchor)).toBeUndefined();

      const meta = store.db
        .prepare("SELECT hashes FROM served_session_meta WHERE session_id = ? AND file_path = ?")
        .get(sessionKey, path) as { hashes: string };
      const mirror = JSON.parse(meta.hashes) as (string | null)[];
      expect(mirror).toHaveLength(20);
      expect(mirror[0]).toBe(lineageRows[0]!.anchor);
    });
  });

  it("an anchor leased before the commit still edits after it, with no drift", async () => {
    const fileContent =
      Array.from({ length: 12 }, (_, index) => `row_${index + 1}`).join("\n") + "\n";
    await withTempFile("lease_survives.txt", fileContent, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const readRes = await readTool.execute(
        "r1",
        { file: "lease_survives.txt", windows: [{ offset: 9, limit: 3 }] },
        undefined,
        undefined,
        ctx,
      );
      const rows = anchorRows(getText(readRes));
      const line9 = extractHash(rows[0]!);
      const line11 = extractHash(rows[2]!);

      const firstEdit = await editTool.execute(
        "e1",
        {
          file: "lease_survives.txt",
          edits: [{ at: "in-place", anchor_from: line9, anchor_to: line9, text: "row_9 edited" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(firstEdit)).toContain("Successfully edited");

      const secondEdit = await editTool.execute(
        "e2",
        {
          file: "lease_survives.txt",
          edits: [
            { at: "in-place", anchor_from: line11, anchor_to: line11, text: "row_11 edited" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(secondEdit)).toContain("Successfully edited");

      const lines = (await readFile(path, "utf-8")).split("\n");
      expect(lines[8]).toBe("row_9 edited");
      expect(lines[10]).toBe("row_11 edited");
      expect(lines[11]).toBe("row_12");
    });
  });

  it("an anchor leased before the commit still edits after it, with intervening drift", async () => {
    const fileContent =
      Array.from({ length: 12 }, (_, index) => `row_${index + 1}`).join("\n") + "\n";
    await withTempFile("lease_survives_drift.txt", fileContent, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const readRes = await readTool.execute(
        "r1",
        { file: "lease_survives_drift.txt", windows: [{ offset: 9, limit: 3 }] },
        undefined,
        undefined,
        ctx,
      );
      const rows = anchorRows(getText(readRes));
      const line9 = extractHash(rows[0]!);
      const line11 = extractHash(rows[2]!);

      const firstEdit = await editTool.execute(
        "e1",
        {
          file: "lease_survives_drift.txt",
          edits: [{ at: "in-place", anchor_from: line9, anchor_to: line9, text: "row_9 edited" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(firstEdit)).toContain("Successfully edited");

      const afterCommit = await readFile(path, "utf-8");
      await writeFile(path, `drift_1\ndrift_2\n${afterCommit}`, "utf-8");

      const secondEdit = await editTool.execute(
        "e2",
        {
          file: "lease_survives_drift.txt",
          edits: [
            { at: "in-place", anchor_from: line11, anchor_to: line11, text: "row_11 edited" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(secondEdit)).toContain("Successfully edited");

      const lines = (await readFile(path, "utf-8")).split("\n");
      expect(lines[10]).toBe("row_9 edited");
      expect(lines[12]).toBe("row_11 edited");
      expect(lines[13]).toBe("row_12");
    });
  });

  it("unit: re-granting an unchanged in-transaction lease set refreshes only its timestamps", async () => {
    const content = "l1\nl2\nl3\n";
    await withTempFile("regrant_fast.txt", content, async ({ path }) => {
      const store = await loadHashStore();
      const hashes = await materializedLineHashes(content, path);
      const hash = snapshotHashFor(content);
      await upsertSnapshotFor({
        path,
        snapshotHash: hash,
        lineCount: 3,
        hashes,
        content,
      });
      const sessionKey = "regrant-fast";
      const rows = [
        { position: 0, hash: hashes[0]! },
        { position: 2, hash: hashes[2]! },
      ];
      grantLeasesInTransaction(store.db, sessionKey, path, rows, hash);
      const before = loadLeases(store, sessionKey, path);
      expect(before).toHaveLength(2);
      store.db
        .prepare(
          "UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ? AND anchor = ?",
        )
        .run(sessionKey, path, hashes[0]!);
      grantLeasesInTransaction(
        store.db,
        "regrant-other",
        path,
        [{ position: 1, hash: hashes[1]! }],
        hash,
      );
      store.db
        .prepare("UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ?")
        .run("regrant-other", path);

      let strategy;
      store.db.exec("BEGIN IMMEDIATE");
      try {
        strategy = grantLeasesInTransaction(store.db, sessionKey, path, rows, hash);
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(strategy).toBe("refresh");

      const after = loadLeases(store, sessionKey, path);
      expect(
        after.map(({ anchor, line_id, canon_hash, served_snapshot_hash, served_line_number }) => ({
          anchor,
          line_id,
          canon_hash,
          served_snapshot_hash,
          served_line_number,
        })),
      ).toEqual(
        before.map(({ anchor, line_id, canon_hash, served_snapshot_hash, served_line_number }) => ({
          anchor,
          line_id,
          canon_hash,
          served_snapshot_hash,
          served_line_number,
        })),
      );
      expect(after.every((lease) => lease.updated_at > 1)).toBe(true);
      expect(after.every((lease) => lease.retired_at === null)).toBe(true);
      expect(loadLeases(store, "regrant-other", path).map((lease) => lease.updated_at)).toEqual([
        1,
      ]);
    });
  });

  it("unit: skips rewriting a lease set that was refreshed inside the refresh horizon", async () => {
    const content = "l1\nl2\nl3\n";
    await withTempFile("regrant_fresh.txt", content, async ({ path }) => {
      const sessionKey = "regrant-fresh";
      const store = await loadHashStore();
      const hashes = await materializedLineHashes(content, path);
      const hash = snapshotHashFor(content);
      await upsertSnapshotFor({ path, snapshotHash: hash, lineCount: 3, hashes, content });
      const rows = [
        { position: 0, hash: hashes[0]! },
        { position: 2, hash: hashes[2]! },
      ];
      grantLeasesInTransaction(store.db, sessionKey, path, rows, hash);
      const freshStamp = Date.now() - 10_000;
      store.db
        .prepare("UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?")
        .run(freshStamp, sessionKey, path);

      store.db.exec("BEGIN IMMEDIATE");
      let freshStrategy: unknown;
      try {
        freshStrategy = grantLeasesInTransaction(store.db, sessionKey, path, rows, hash);
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(freshStrategy).toBe("refresh");
      expect(loadLeases(store, sessionKey, path).map((lease) => lease.updated_at)).toEqual([
        freshStamp,
        freshStamp,
      ]);

      const staleStamp = Date.now() - SERVED_LEASE_REFRESH_INTERVAL_MS - 1_000;
      store.db
        .prepare("UPDATE served_leases SET updated_at = ? WHERE session_id = ? AND file_path = ?")
        .run(staleStamp, sessionKey, path);
      store.db.exec("BEGIN IMMEDIATE");
      let staleStrategy: unknown;
      try {
        staleStrategy = grantLeasesInTransaction(store.db, sessionKey, path, rows, hash);
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(staleStrategy).toBe("refresh");
      expect(
        loadLeases(store, sessionKey, path).every((lease) => lease.updated_at > staleStamp),
      ).toBe(true);
    });
  });

  it("unit: falls back to the full upsert when the lease set or an identity differs", async () => {
    const content = "l1\nl2\nl3\n";
    await withTempFile("regrant_fallback.txt", content, async ({ path }) => {
      const store = await loadHashStore();
      const hashes = await materializedLineHashes(content, path);
      const hash = snapshotHashFor(content);
      await upsertSnapshotFor({
        path,
        snapshotHash: hash,
        lineCount: 3,
        hashes,
        content,
      });
      const sessionKey = "regrant-fallback";
      grantLeasesInTransaction(
        store.db,
        sessionKey,
        path,
        [
          { position: 0, hash: hashes[0]! },
          { position: 2, hash: hashes[2]! },
        ],
        hash,
      );
      const expectedCanon = loadLeases(store, sessionKey, path)[0]!.canon_hash;
      store.db
        .prepare(
          "UPDATE served_leases SET updated_at = 1, canon_hash = 'stale' " +
            "WHERE session_id = ? AND file_path = ? AND anchor = ?",
        )
        .run(sessionKey, path, hashes[0]!);
      store.db
        .prepare("UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ?")
        .run(sessionKey, path);

      let fallbackStrategy;
      store.db.exec("BEGIN IMMEDIATE");
      try {
        fallbackStrategy = grantLeasesInTransaction(
          store.db,
          sessionKey,
          path,
          [
            { position: 0, hash: hashes[0]! },
            { position: 2, hash: hashes[2]! },
          ],
          hash,
        );
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(fallbackStrategy).toBe("upsert");

      const repaired = loadLeases(store, sessionKey, path);
      expect(repaired.find((lease) => lease.anchor === hashes[0])?.canon_hash).toBe(expectedCanon);
      expect(repaired.every((lease) => lease.updated_at > 1)).toBe(true);

      store.db
        .prepare("UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ?")
        .run(sessionKey, path);
      let partialStrategy;
      store.db.exec("BEGIN IMMEDIATE");
      try {
        partialStrategy = grantLeasesInTransaction(
          store.db,
          sessionKey,
          path,
          [{ position: 0, hash: hashes[0]! }],
          hash,
        );
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(partialStrategy).toBe("upsert");
      const partial = loadLeases(store, sessionKey, path);
      expect(partial.find((lease) => lease.anchor === hashes[0])?.updated_at).toBeGreaterThan(1);
      expect(partial.find((lease) => lease.anchor === hashes[2])?.updated_at).toBe(1);
    });
  });

  it("unit: null validated lineage with refreshRemaining grants nothing and refreshes nothing", async () => {
    const content = "l1\nl2\nl3\n";
    await withTempFile("grant_null_lineage.txt", content, async ({ path }) => {
      const store = await loadHashStore();
      const hashes = await materializedLineHashes(content, path);
      const hash = snapshotHashFor(content);
      await upsertSnapshotFor({ path, snapshotHash: hash, lineCount: 3, hashes, content });
      const sessionKey = "grant-null-lineage";
      grantLeasesInTransaction(
        store.db,
        sessionKey,
        path,
        [
          { position: 0, hash: hashes[0]! },
          { position: 2, hash: hashes[2]! },
        ],
        hash,
      );
      store.db
        .prepare("UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ?")
        .run(sessionKey, path);
      const before = loadLeases(store, sessionKey, path);

      let strategy;
      store.db.exec("BEGIN IMMEDIATE");
      try {
        strategy = grantLeasesInTransaction(
          store.db,
          sessionKey,
          path,
          [{ position: 1, hash: hashes[1]! }],
          hash,
          { refreshRemaining: true, validatedLineage: null },
        );
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(strategy).toBe("none");
      expect(loadLeases(store, sessionKey, path)).toEqual(before);
      expect(before.every((lease) => lease.updated_at === 1)).toBe(true);
      expect(before.some((lease) => lease.anchor === hashes[1])).toBe(false);
    });
  });

  it("unit: a validated lineage bound to another snapshot grants and refreshes nothing", async () => {
    const contentA = "a1\na2\na3\n";
    const contentB = "b1\nb2\nb3\n";
    await withTempFile("grant_mismatch.txt", contentB, async ({ path }) => {
      const store = await loadHashStore();
      const hashesA = await materializedLineHashes(contentA, path);
      const hashA = snapshotHashFor(contentA);
      await upsertSnapshotFor({
        path,
        snapshotHash: hashA,
        lineCount: 3,
        hashes: hashesA,
        content: contentA,
      });
      const hashesB = await materializedLineHashes(contentB, path);
      const hashB = snapshotHashFor(contentB);
      await upsertSnapshotFor({
        path,
        snapshotHash: hashB,
        lineCount: 3,
        hashes: hashesB,
        content: contentB,
      });
      const rowA = store.db
        .prepare(
          "SELECT snapshot_id, snapshot_hash, lineage, line_count FROM file_snapshots " +
            "WHERE path = ? AND snapshot_hash = ?",
        )
        .get(path, hashA) as {
        snapshot_id: number;
        snapshot_hash: string;
        lineage: Uint8Array;
        line_count: number;
      };
      const lineageA = prepareSnapshotLineage(rowA.lineage, rowA.line_count, {
        snapshotId: rowA.snapshot_id,
        snapshotHash: rowA.snapshot_hash,
      });
      expect(lineageA).not.toBeNull();

      const sessionKey = "grant-mismatch";
      grantLeasesInTransaction(
        store.db,
        sessionKey,
        path,
        [{ position: 2, hash: hashesB[2]! }],
        hashB,
      );
      store.db
        .prepare("UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ?")
        .run(sessionKey, path);
      const before = loadLeases(store, sessionKey, path);

      let strategy;
      store.db.exec("BEGIN IMMEDIATE");
      try {
        strategy = grantLeasesInTransaction(
          store.db,
          sessionKey,
          path,
          [
            { position: 0, hash: hashesB[0]! },
            { position: 1, hash: hashesB[1]! },
          ],
          hashB,
          { refreshRemaining: true, validatedLineage: lineageA },
        );
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(strategy).toBe("none");
      expect(loadLeases(store, sessionKey, path)).toEqual(before);
      expect(before.every((lease) => lease.updated_at === 1)).toBe(true);
      expect(before.some((lease) => lease.anchor === hashesB[0])).toBe(false);

      const rowB = store.db
        .prepare(
          "SELECT snapshot_id, snapshot_hash, lineage, line_count FROM file_snapshots " +
            "WHERE path = ? AND snapshot_hash = ?",
        )
        .get(path, hashB) as typeof rowA;
      const lineageB = prepareSnapshotLineage(rowB.lineage, rowB.line_count, {
        snapshotId: rowB.snapshot_id,
        snapshotHash: rowB.snapshot_hash,
      });
      expect(lineageB).not.toBeNull();
      let validStrategy;
      store.db.exec("BEGIN IMMEDIATE");
      try {
        validStrategy = grantLeasesInTransaction(
          store.db,
          sessionKey,
          path,
          [{ position: 0, hash: hashesB[0]! }],
          hashB,
          { refreshRemaining: true, validatedLineage: lineageB },
        );
        store.db.exec("COMMIT");
      } catch (error) {
        store.db.exec("ROLLBACK");
        throw error;
      }
      expect(validStrategy).toBe("upsert");
      const after = loadLeases(store, sessionKey, path);
      expect(after.find((lease) => lease.anchor === hashesB[0])?.retired_at).toBeNull();
      expect(after.every((lease) => lease.updated_at > 1)).toBe(true);
    });
  });

  it("logs a skipped non-empty lease grant when no live row can be leased", async () => {
    const content = "a\nb\n";
    await withTempFile("lease-none-log.txt", content, async ({ path }) => {
      const store = await loadHashStore();
      const hash = snapshotHashFor(content);
      const hashes = await materializedLineHashes(content, path);
      const before = readDiagnostics().length;
      await upsertSnapshotFor(
        { path, snapshotHash: hash, lineCount: 2, hashes, content },
        { leases: { sessionKey: "log-none", rows: [{ position: 0, hash: null }] } },
      );
      const records = readDiagnostics().slice(before);
      const logged = records.filter(
        (record) =>
          record.scope === "snapshot-store" && record.message.includes("lease grant skipped"),
      );
      expect(logged).toHaveLength(1);
      expect(logged[0]?.message).toContain(`path=${path}`);
      const leases = loadLeases(store, "log-none", path);
      expect(leases).toEqual([]);
    });
  });
});
