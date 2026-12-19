import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "fs/promises";
import {
  withTempFile,
  setupIntegrationTest,
  getText,
  extractHash,
  anchorRows,
  materializedLineHashes,
} from "../support/fixtures";
import { loadHashStore } from "../../src/hash-store";
import { snapshotHashFor, upsertSnapshotFor } from "../../src/snapshot-store";
import {
  grantLeasesInTransaction,
  loadLeases,
  sessionKeyFor,
} from "../../src/served-session/session";
import { lineHashes } from "../../src/hashline/hash-identity.js";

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
      const lineageRows = store.db
        .prepare(
          "SELECT ll.anchor AS anchor, ll.line_number AS line_number FROM line_lineage ll " +
            "JOIN file_snapshots fs ON fs.snapshot_id = ll.snapshot_id " +
            "WHERE fs.path = ? AND fs.snapshot_hash = ? ORDER BY ll.line_number",
        )
        .all(path, snapshotHash) as Array<{ anchor: string; line_number: number }>;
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
});
