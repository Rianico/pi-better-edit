import { describe, expect, it } from "vitest";
import { realpath, rename, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { anchorRows, getText, setupIntegrationTest, withTempFile } from "../support/fixtures";
import { snapshotLineageRows } from "../support/lineage-fixture";
import { loadHashStore } from "../../src/hash-store";
import { lineHashes } from "../../src/hashline/hash-identity.js";
import { contentChecksum } from "../../src/hashline/hasher.js";
import { fileSnap, prepareFile, statKeyOf } from "../../src/file-content/index.js";
import {
  adoptStatSnapshotFor,
  findStatSnapshotFor,
  snapshotHashFor,
} from "../../src/snapshot-store";
import { loadLeases, sessionKeyFor } from "../../src/served-session/session";
import { rowBoundLoadedViewMeta } from "../../src/snapshot-lineage.js";

const CONTENT_A = "alpha\nbravo\ncharlie\ndelta\n";
const CONTENT_B = "alphA\nbravO\ncharliE\ndeltA\n";

interface SnapshotRow {
  snapshot_id: number;
  snapshot_hash: string;
  line_count: number;
  stat_key: string | null;
}

async function canonical(path: string): Promise<string> {
  return realpath(path);
}

/** The anchors `hashesFor` assigns to `content` at `path`'s canonical identity. */
async function expectedAnchors(path: string, content: string): Promise<string[]> {
  return lineHashes(content, await canonical(path));
}

function servedHashes(result: { content: Array<{ text?: string }> }): string[] {
  return anchorRows(getText(result)).map((row) => row.split("│")[0]!);
}

async function rows<T>(sql: string, ...params: (string | number)[]): Promise<T[]> {
  const store = await loadHashStore();
  return store.db.prepare(sql).all(...params) as unknown as T[];
}

async function snapshotRows(path: string): Promise<SnapshotRow[]> {
  return rows<SnapshotRow>(
    "SELECT snapshot_id, snapshot_hash, line_count, stat_key FROM file_snapshots WHERE path = ?",
    await canonical(path),
  );
}

describe("stat-identity snapshot adoption (ADR-0043)", () => {
  it("serves an unchanged re-read from the committed snapshot and stamps its stat identity", async () => {
    await withTempFile("stat-stable.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);

      const first = await readTool.execute(
        "r0",
        { file: "stat-stable.txt" },
        undefined,
        undefined,
        ctx,
      );
      const second = await readTool.execute(
        "r1",
        { file: "stat-stable.txt" },
        undefined,
        undefined,
        ctx,
      );

      expect(getText(second)).toBe(getText(first));
      expect((second.details as { snapshotId?: string }).snapshotId).toBe(
        (first.details as { snapshotId?: string }).snapshotId,
      );

      const [row] = await snapshotRows(path);
      expect(row?.snapshot_hash).toBe(snapshotHashFor(CONTENT_A));
      expect(row?.stat_key).toBe(statKeyOf(await stat(canonicalPath)));

      const store = await loadHashStore();
      const matched = await findStatSnapshotFor(canonicalPath, row!.stat_key!);
      expect(matched?.snapshotHash).toBe(snapshotHashFor(CONTENT_A));
      expect(matched?.lineCount).toBe(4);
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 1,
        limit: 2,
      });
      // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md — #454 threads the row-bound validated view into statAdoption; the hash/id contract is unchanged.
      expect(Object.keys(prepared.statAdoption!).sort()).toEqual([
        "snapshotHash",
        "snapshotId",
        "view",
      ]);
      expect(prepared.statAdoption!.snapshotHash).toBe(snapshotHashFor(CONTENT_A));
      expect(prepared.statAdoption!.snapshotId).toBe(
        (await fileSnap(path, contentChecksum(CONTENT_A))).snapshotId,
      );
      expect(prepared.statAdoption?.view).toBeDefined();
      expect(rowBoundLoadedViewMeta(prepared.statAdoption!.view)).toEqual({
        path: canonicalPath,
        snapshotId: row!.snapshot_id,
        snapshotHash: snapshotHashFor(CONTENT_A),
      });
    });
  });
  it("rejects adoption when the row line_count no longer matches the view (#454 round-1)", async () => {
    await withTempFile("stat-linecount.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);
      await readTool.execute("r0", { file: "stat-linecount.txt" }, undefined, undefined, ctx);
      const store = await loadHashStore();
      const [row] = await snapshotRows(path);
      const matched = await findStatSnapshotFor(canonicalPath, row!.stat_key!);
      expect(matched?.view).toBeDefined();
      store.db
        .prepare("UPDATE file_snapshots SET line_count = line_count + 1 WHERE snapshot_id = ?")
        .run(matched!.view!.snapshotId);
      const committed = await adoptStatSnapshotFor({
        path: canonicalPath,
        statKey: row!.stat_key!,
        snapshotHash: row!.snapshot_hash,
        view: matched!.view!,
      });
      expect(committed).toBe(false);
    });
  });

  it("resolves only the served page's anchors, never the whole file's identity", async () => {
    const lines = Array.from({ length: 6000 }, (_, index) => `line ${index} of the fixture`);
    await withTempFile("stat-page.txt", lines.join("\n") + "\n", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute(
        "r0",
        { file: "stat-page.txt", offset: 1, limit: 5 },
        undefined,
        undefined,
        ctx,
      );

      const store = await loadHashStore();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 10,
        limit: 20,
      });

      expect(prepared.lineTotals.split).toBe(6000);
      expect(prepared.statAdoption).toBeDefined();
      expect(prepared.fileHashes).toHaveLength(20);
      expect(prepared.served).toHaveLength(20);
      expect(prepared.fileHashes).toEqual(
        (await expectedAnchors(path, lines.join("\n") + "\n")).slice(9, 29),
      );
    });
  });

  it("re-adopts a served page by refreshing leases without changing line identities", async () => {
    await withTempFile("stat-regrant.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);
      const sessionKey = sessionKeyFor(ctx);
      const first = await readTool.execute(
        "r0",
        { file: "stat-regrant.txt" },
        undefined,
        undefined,
        ctx,
      );
      const store = await loadHashStore();
      const before = loadLeases(store, sessionKey, canonicalPath);
      expect(before).toHaveLength(4);
      store.db
        .prepare("UPDATE served_leases SET updated_at = 1 WHERE session_id = ? AND file_path = ?")
        .run(sessionKey, canonicalPath);
      store.db
        .prepare(
          "UPDATE served_leases SET retired_at = 99 WHERE session_id = ? AND file_path = ? AND anchor = ?",
        )
        .run(sessionKey, canonicalPath, before[0]!.anchor);

      const second = await readTool.execute(
        "r1",
        { file: "stat-regrant.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(second)).toBe(getText(first));

      const after = loadLeases(store, sessionKey, canonicalPath);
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
      expect(after.every((lease) => lease.retired_at === null)).toBe(true);
      expect(after.every((lease) => lease.updated_at > 1)).toBe(true);
    });
  });

  it("prepares a stat-adopted page with noPersist without writing the store", async () => {
    await withTempFile("stat-preview.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r0", { file: "stat-preview.txt" }, undefined, undefined, ctx);
      const store = await loadHashStore();
      const snapshotsBefore = await rows(
        "SELECT snapshot_id, snapshot_hash, stat_key FROM file_snapshots ORDER BY snapshot_id",
      );
      const leasesBefore = await rows(
        "SELECT * FROM served_leases ORDER BY session_id, file_path, anchor",
      );
      const metaBefore = await rows(
        "SELECT * FROM served_session_meta ORDER BY session_id, file_path",
      );

      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 1,
        limit: 2,
      });

      expect(prepared.statAdoption?.snapshotHash).toBe(snapshotHashFor(CONTENT_A));
      expect(prepared.fileHashes).toHaveLength(2);
      expect(
        await rows(
          "SELECT snapshot_id, snapshot_hash, stat_key FROM file_snapshots ORDER BY snapshot_id",
        ),
      ).toEqual(snapshotsBefore);
      expect(
        await rows("SELECT * FROM served_leases ORDER BY session_id, file_path, anchor"),
      ).toEqual(leasesBefore);
      expect(
        await rows("SELECT * FROM served_session_meta ORDER BY session_id, file_path"),
      ).toEqual(metaBefore);
    });
  });

  it("detects a same-size, same-mtime content change through the fallback", async () => {
    await withTempFile("stat-lying.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);
      const before = await stat(canonicalPath);

      const first = await readTool.execute(
        "r0",
        { file: "stat-lying.txt" },
        undefined,
        undefined,
        ctx,
      );
      const anchorsA = servedHashes(first);
      expect(anchorsA).toEqual(await expectedAnchors(path, CONTENT_A));

      await writeFile(path, CONTENT_B, "utf-8");
      await utimes(canonicalPath, before.atime, before.mtime);
      const lyingKey = statKeyOf(await stat(canonicalPath));
      const store = await loadHashStore();
      store.db
        .prepare("UPDATE file_snapshots SET stat_key = ? WHERE path = ? AND snapshot_hash = ?")
        .run(lyingKey, canonicalPath, snapshotHashFor(CONTENT_A));

      const second = await readTool.execute(
        "r1",
        { file: "stat-lying.txt" },
        undefined,
        undefined,
        ctx,
      );
      const anchorsB = servedHashes(second);
      expect(anchorsB).toEqual(await expectedAnchors(path, CONTENT_B));
      expect(anchorsB).not.toEqual(anchorsA);
      expect(getText(second)).toContain("alphA");

      const rowB = (await snapshotRows(path)).find(
        (row) => row.snapshot_hash === snapshotHashFor(CONTENT_B),
      );
      expect(rowB?.stat_key).toBe(lyingKey);
      expect((await findStatSnapshotFor(canonicalPath, lyingKey))?.snapshotHash).toBe(
        snapshotHashFor(CONTENT_B),
      );
    });
  });

  it("falls back on touch-without-content-change and re-stamps the new identity", async () => {
    await withTempFile("stat-touch.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);

      const first = await readTool.execute(
        "r0",
        { file: "stat-touch.txt" },
        undefined,
        undefined,
        ctx,
      );
      const [before] = await snapshotRows(path);
      await utimes(canonicalPath, new Date(), new Date(Date.now() + 5_000));
      const touchedKey = statKeyOf(await stat(canonicalPath));

      expect(touchedKey).not.toBe(before?.stat_key);
      expect(await findStatSnapshotFor(canonicalPath, touchedKey)).toBeUndefined();

      const second = await readTool.execute(
        "r1",
        { file: "stat-touch.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(second)).toBe(getText(first));
      expect(servedHashes(second)).toEqual(await expectedAnchors(path, CONTENT_A));

      const store = await loadHashStore();
      expect((await snapshotRows(path))[0]?.stat_key).toBe(touchedKey);
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
      });
      expect(prepared.statAdoption?.snapshotHash).toBe(snapshotHashFor(CONTENT_A));
    });
  });

  it("falls back on an atomic rename and adopts the new inode's content", async () => {
    await withTempFile("stat-rename.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);

      await readTool.execute("r0", { file: "stat-rename.txt" }, undefined, undefined, ctx);
      const [before] = await snapshotRows(path);

      const replacement = join(cwd, "stat-rename.next");
      await writeFile(replacement, CONTENT_B, "utf-8");
      await rename(replacement, canonicalPath);
      const replacedKey = statKeyOf(await stat(canonicalPath));
      expect(replacedKey.split(":")[0]).not.toBe(before?.stat_key?.split(":")[0]);
      expect(await findStatSnapshotFor(canonicalPath, replacedKey)).toBeUndefined();

      const second = await readTool.execute(
        "r1",
        { file: "stat-rename.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(servedHashes(second)).toEqual(await expectedAnchors(path, CONTENT_B));
      expect(getText(second)).toContain("charliE");

      const adopted = (await snapshotRows(path)).find(
        (row) => row.snapshot_hash === snapshotHashFor(CONTENT_B),
      );
      expect(adopted?.stat_key).toBe(replacedKey);
      expect((await findStatSnapshotFor(canonicalPath, replacedKey))?.snapshotHash).toBe(
        snapshotHashFor(CONTENT_B),
      );
    });
  });

  it("keeps edit resolution working across a stat adoption", async () => {
    await withTempFile("stat-edit.txt", CONTENT_A, async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      await readTool.execute("r0", { file: "stat-edit.txt" }, undefined, undefined, ctx);
      const read = await readTool.execute(
        "r1",
        { file: "stat-edit.txt" },
        undefined,
        undefined,
        ctx,
      );
      const anchors = servedHashes(read);
      const edited = await editTool.execute(
        "e0",
        {
          file: "stat-edit.txt",
          edits: [
            { at: "in-place", anchor_from: anchors[1], anchor_to: anchors[1], text: "BRAVO" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(edited)).toContain("BRAVO");
    });
  });

  it.each([
    ["missing", null],
    ["corrupt", (blob: Uint8Array) => blob.slice(0, blob.byteLength - 1)],
  ] as const)(
    "rejects stat adoption for a %s-lineage snapshot, rolls back, and heals via content-hash",
    async (label, corrupt) => {
      await withTempFile(`stat-${label}-lineage.txt`, CONTENT_A, async ({ cwd, path }) => {
        const { ctx, readTool } = setupIntegrationTest(cwd);
        const canonicalPath = await canonical(path);
        const sessionKey = sessionKeyFor(ctx);
        const first = await readTool.execute(
          "r0",
          { file: `stat-${label}-lineage.txt` },
          undefined,
          undefined,
          ctx,
        );
        const expected = servedHashes(first);

        const store = await loadHashStore();
        const [row] = await rows<SnapshotRow & { lineage: Uint8Array | null }>(
          "SELECT snapshot_id, snapshot_hash, line_count, stat_key, lineage FROM file_snapshots WHERE path = ?",
          canonicalPath,
        );
        expect(row?.stat_key).toBeDefined();
        const corrupted = corrupt === null ? null : corrupt(row!.lineage!);
        store.db
          .prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?")
          .run(corrupted, row!.snapshot_id);

        const leasesBefore = await rows(
          "SELECT * FROM served_leases ORDER BY session_id, file_path, anchor",
        );
        const metaBefore = await rows(
          "SELECT * FROM served_session_meta ORDER BY session_id, file_path",
        );
        const committed = await adoptStatSnapshotFor(
          {
            path: canonicalPath,
            statKey: row!.stat_key!,
            snapshotHash: row!.snapshot_hash,
          },
          {
            retireLeases: true,
            leases: { sessionKey, rows: [{ position: 0, hash: expected[0]! }] },
            servedMirror: { sessionKey, denseHashes: expected },
          },
        );
        expect(committed).toBe(false);
        expect(
          await rows("SELECT * FROM served_leases ORDER BY session_id, file_path, anchor"),
        ).toEqual(leasesBefore);
        expect(
          await rows("SELECT * FROM served_session_meta ORDER BY session_id, file_path"),
        ).toEqual(metaBefore);
        const adoptedRow = await rows<{ lineage: Uint8Array | null }>(
          "SELECT lineage FROM file_snapshots WHERE snapshot_id = ?",
          row!.snapshot_id,
        );
        expect(adoptedRow[0]?.lineage).toEqual(corrupted);

        const second = await readTool.execute(
          "r1",
          { file: `stat-${label}-lineage.txt` },
          undefined,
          undefined,
          ctx,
        );
        expect(getText(second)).toBe(getText(first));
        expect(servedHashes(second)).toEqual(expected);
        const healed = await rows<{
          snapshot_hash: string;
          stat_key: string | null;
          lineage: Uint8Array | null;
        }>(
          "SELECT snapshot_hash, stat_key, lineage FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
          canonicalPath,
          row!.snapshot_hash,
        );
        expect(healed).toHaveLength(1);
        expect(healed[0]?.stat_key).toBe(row!.stat_key);
        expect(healed[0]?.lineage?.byteLength).toBe(4 * 16);
        expect((await findStatSnapshotFor(canonicalPath, row!.stat_key!))?.snapshotHash).toBe(
          row!.snapshot_hash,
        );
        const activeLeases = loadLeases(store, sessionKey, canonicalPath).filter(
          (lease) => lease.retired_at === null,
        );
        expect(activeLeases.map((lease) => lease.anchor).sort()).toEqual([...expected].sort());
      });
    },
  );

  it("renders the empty file's marker from the adopted snapshot", async () => {
    await withTempFile("stat-empty.txt", "", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const first = await readTool.execute(
        "r0",
        { file: "stat-empty.txt" },
        undefined,
        undefined,
        ctx,
      );
      const second = await readTool.execute(
        "r1",
        { file: "stat-empty.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(second)).toBe(getText(first));
      expect(getText(second)).toContain("empty");

      const store = await loadHashStore();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
      });
      expect(prepared.statAdoption?.snapshotHash).toBe(snapshotHashFor(""));
      expect(prepared.lineTotals.split).toBe(1);
    });
  });

  it("slices a multi-window page from the adopted snapshot", async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `window line ${index}`);
    await withTempFile("stat-windows.txt", lines.join("\n") + "\n", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const windows = [
        { offset: 2, limit: 3 },
        { offset: 12, limit: 4 },
        { offset: 19, limit: 5 },
      ];
      const first = await readTool.execute(
        "r0",
        { file: "stat-windows.txt", windows },
        undefined,
        undefined,
        ctx,
      );
      const second = await readTool.execute(
        "r1",
        { file: "stat-windows.txt", windows },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(second)).toBe(getText(first));

      const store = await loadHashStore();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        windows,
      });
      expect(prepared.statAdoption).toBeDefined();
      const all = await expectedAnchors(path, lines.join("\n") + "\n");
      expect(prepared.served.map((row) => row.hash)).toEqual([
        ...all.slice(1, 4),
        ...all.slice(11, 15),
        ...all.slice(18, 20),
      ]);
    });
  });

  it("falls back from a lying stat identity to alignment identities for the current content", async () => {
    const contentA = "keep\nold\nline\n";
    const contentB = "keep\nnew\nline\n";
    await withTempFile("stat-lineids.txt", contentA, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await canonical(path);
      await readTool.execute("r0", { file: "stat-lineids.txt" }, undefined, undefined, ctx);
      const before = await stat(canonicalPath);
      await writeFile(path, contentB, "utf-8");
      await utimes(canonicalPath, before.atime, before.mtime);
      const lyingKey = statKeyOf(await stat(canonicalPath));
      const store = await loadHashStore();
      store.db
        .prepare("UPDATE file_snapshots SET stat_key = ? WHERE path = ? AND snapshot_hash = ?")
        .run(lyingKey, canonicalPath, snapshotHashFor(contentA));

      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
      });
      expect(prepared.statAdoption).toBeUndefined();
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — keep->1, new unpaired, line->3.
      expect(prepared.lineIds).toEqual([1, null, 3]);

      const second = await readTool.execute(
        "r1",
        { file: "stat-lineids.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(second)).toContain("new");
      const row = store.db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
        .get(canonicalPath, snapshotHashFor(contentB)) as { snapshot_id: number } | undefined;
      expect(row).toBeDefined();
      const lineage = snapshotLineageRows(store.db, row!.snapshot_id);
      expect(lineage.map((entry) => entry.lineId)).toEqual([1, 4, 3]);
    });
  });

  it.each([
    [
      "masked byte0",
      (blob: Uint8Array) => {
        blob[12] = 0x80 | 0x21;
      },
    ],
    [
      "byte1 control",
      (blob: Uint8Array) => {
        blob[12 + 1] = 0x21;
      },
    ],
    [
      "byte3 non-ASCII",
      (blob: Uint8Array) => {
        blob[12 + 3] = 0xff;
      },
    ],
  ] as const)(
    "falls back when a stat-matched blob has a tampered %s anchor",
    async (_label, tamper) => {
      await withTempFile("stat-tampered.txt", CONTENT_A, async ({ cwd, path }) => {
        const { ctx, readTool } = setupIntegrationTest(cwd);
        const canonicalPath = await canonical(path);
        await readTool.execute("r0", { file: "stat-tampered.txt" }, undefined, undefined, ctx);
        const [snapshot] = await snapshotRows(path);
        const store = await loadHashStore();
        const row = store.db
          .prepare(
            "SELECT snapshot_id, lineage FROM file_snapshots WHERE path = ? AND snapshot_hash = ?",
          )
          .get(canonicalPath, snapshot!.snapshot_hash) as {
          snapshot_id: number;
          lineage: Uint8Array;
        };
        const tampered = row.lineage.slice();
        tamper(tampered);
        store.db
          .prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?")
          .run(tampered, row.snapshot_id);

        const matched = await findStatSnapshotFor(canonicalPath, snapshot!.stat_key!);
        expect(matched).toBeDefined();
        expect(() => matched!.anchorsInRange(0, 1)).toThrow(/invalid packed lineage/);

        const prepared = await prepareFile(path, cwd, {
          store,
          noPersist: true,
          render: "served",
          offset: 1,
          limit: 1,
        });
        expect(prepared.statAdoption).toBeUndefined();
        expect(prepared.fileHashes).toEqual(await expectedAnchors(path, CONTENT_A));
      });
    },
  );
});
