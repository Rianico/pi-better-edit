/**
 * Issue #339, producer side: `undo_last_edit` re-derives a pin recorded under a foreign snapshot
 * epoch before it adopts (spec §7.2.9).
 *
 * A pin is `CANON_VERSION:ANCHOR_GENERATION:checksum`, so a canon-only change moves the epoch while
 * leaving raw anchor identity untouched. Re-adopting the foreign-epoch key verbatim would lease the
 * restored rows under a key the next edit refuses to read, which is the §7.2.9 failure: the undo's
 * own anchors become unusable without an intermediate read. The re-derived key carries the current
 * epoch, so the restored lease serves the next edit directly.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { loadHashStore } from "../../src/hash-store.js";
import { upsertUndo } from "../../src/undo-store.js";
import { ANCHOR_GENERATION, CANON_VERSION } from "../../src/hashline/canon-epoch.js";
import { fileHashesFor } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { contentChecksum } from "../../src/hashline/hasher.js";
import { snapshotHashFor, upsertSnapshot } from "../../src/snapshot-store";
import { splitLines } from "../../src/utils.js";
import {
  TEST_SESSION_ID,
  getText,
  setupIntegrationTest,
  withTempDir,
  withTempFile,
} from "../support/fixtures";
import { getServed } from "../../src/served-session/session.js";

const PRE = "aaa\nbbb\nccc\n";
const POST = "aaa\nBBB\nccc\n";

beforeAll(async () => {
  await initHasher();
});

interface PlantPinnedUndoOptions {
  transactionId?: string | null;
  before?: string;
  rawPre?: string | null;
}

/**
 * The state an edit leaves behind: `POST` committed as the file's current snapshot, and the
 * `POST` -> `before` undo row pinned to `snapshotHash`. `POST` is committed so the undo's pre-image
 * derivation is a cache hit, leaving the `line_id_counters` delta owned by the adoption alone.
 */
async function plantPinnedUndo(
  abs: string,
  snapshotHash: string,
  { transactionId = null, before = PRE, rawPre = null }: PlantPinnedUndoOptions = {},
): Promise<void> {
  const store = await loadHashStore();
  const hashes = await fileHashesFor(abs, before);
  upsertSnapshot(store, {
    path: abs,
    snapshotHash: snapshotHashFor(before),
    lineCount: splitLines(before).length,
    hashes,
    content: before,
  });
  // Ref: docs/adr/0013-anchor-identity-derives-from-raw-bytes.md — plant the foreign-epoch snapshot row by renaming after a current-epoch commit; the undo pin below keeps the foreign hash.
  if (snapshotHash !== snapshotHashFor(before)) {
    store.db
      .prepare("UPDATE file_snapshots SET snapshot_hash = ? WHERE path = ? AND snapshot_hash = ?")
      .run(snapshotHash, abs, snapshotHashFor(before));
  }
  upsertSnapshot(store, {
    path: abs,
    snapshotHash: snapshotHashFor(POST),
    lineCount: splitLines(POST).length,
    hashes: await fileHashesFor(abs, POST),
    content: POST,
  });
  upsertUndo(
    store,
    abs,
    {
      content: before,
      bom: "",
      ending: "\n",
      hashes,
      resultContent: POST,
      anchorGeneration: ANCHOR_GENERATION,
      snapshotHash,
      transactionId,
      rawPre,
    },
    TEST_SESSION_ID,
  );
}

async function activeLeaseHashes(abs: string): Promise<string[]> {
  const store = await loadHashStore();
  const rows = store.db
    .prepare(
      "SELECT served_snapshot_hash AS h FROM served_leases WHERE file_path = ? AND retired_at IS NULL",
    )
    .all(abs) as unknown as { h: string }[];
  return rows.map((row) => row.h);
}
type Store = Awaited<ReturnType<typeof loadHashStore>>;

function counterOf(abs: string, store: Store): number | undefined {
  const row = store.db.prepare("SELECT next_id FROM line_id_counters WHERE path = ?").get(abs) as
    | { next_id: number }
    | undefined;
  return row?.next_id;
}

function priorEpochPin(content: string): string {
  return `${CANON_VERSION - 1}:${ANCHOR_GENERATION}:${contentChecksum(content)}`;
}

/** One file's slice of undo's anchored diff (correlated undo prefixes each member with `--- path ---`). */
function diffSection(diff: string | undefined, file: string): string {
  const lines = diff?.split("\n") ?? [];
  const isBanner = (line: string): boolean => line.startsWith("--- ") && line.endsWith(" ---");
  const start = lines.findIndex((line) => {
    if (!isBanner(line)) return false;
    const banner = line.slice(4, -4);
    return banner === file || banner.endsWith(`${sep}${file}`);
  });
  expect(start, `anchored diff section for ${file}`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && isBanner(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/** The restored-side anchor rendered by undo's diff for `line` (`<prefix><anchor>│<content>`). */
function diffAnchorFor(diff: string | undefined, line: string): string {
  const rows = (diff?.split("\n") ?? []).filter(
    (candidate) =>
      (candidate.startsWith(" ") || candidate.startsWith("+")) &&
      candidate.slice(1).split("│").slice(1).join("│") === line,
  );
  expect(rows, `anchored diff rows for ${JSON.stringify(line)}`).toHaveLength(1);
  const anchor = rows[0]!.slice(1).split("│")[0]!;
  expect(anchor).toMatch(/^[A-Za-z0-9]{4}$/);
  return anchor;
}

describe("issue #339 — the undo producer re-derives a foreign-epoch pin", () => {
  it("undo of a prior-canon pin serves anchors the next edit accepts without an intermediate read", async () => {
    await withTempFile("u.txt", POST, async ({ cwd }) => {
      const abs = join(cwd, "u.txt");
      await plantPinnedUndo(abs, priorEpochPin(PRE));

      const { getTool, ctx } = setupIntegrationTest(cwd);
      const undoResult = await getTool("undo_last_edit").execute(
        "u1",
        { path: "u.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(undoResult.isError).toBeFalsy();
      expect(undoResult.details?.warnings).toBeUndefined();
      expect(await readFile(abs, "utf-8")).toBe(PRE);

      expect(await activeLeaseHashes(abs)).toEqual([
        snapshotHashFor(PRE),
        snapshotHashFor(PRE),
        snapshotHashFor(PRE),
      ]);

      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — restored anchors live in the dense-bound mirror, not in undo details rows.
      expect(undoResult.details?.servedRows).toBeUndefined();
      const served = getServed(await loadHashStore(), TEST_SESSION_ID, abs);
      expect(served).toHaveLength(3);
      const anchor = diffAnchorFor(undoResult.details?.diff, "bbb");
      expect(served[1]).toBe(anchor);

      const editResult = await getTool("edit").execute(
        "e1",
        {
          file: "u.txt",
          edits: [{ at: "in-place", anchor_from: anchor, anchor_to: anchor, text: "bbbX" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(editResult.isError).toBeFalsy();
      expect(getText(editResult)).toContain("Successfully edited");
      expect(await readFile(abs, "utf-8")).toBe("aaa\nbbbX\nccc\n");
    });
  });

  it("a correlated undo re-derives each prior-canon pin and serves both files for editing", async () => {
    await withTempDir("undo-epoch-", async (cwd) => {
      const members = [
        { file: "left.txt", before: PRE, restoredLine: "bbb" },
        { file: "right.txt", before: "aaa\nother\nccc\n", restoredLine: "other" },
      ];
      for (const { file, before } of members) {
        const abs = join(cwd, file);
        await writeFile(abs, POST);
        await plantPinnedUndo(abs, priorEpochPin(before), {
          transactionId: "prior-canon-cut",
          before,
          rawPre: before,
        });
      }

      const { undoTool, editTool, ctx } = setupIntegrationTest(cwd);
      const undo = await undoTool.execute("u1", { path: "left.txt" }, undefined, undefined, ctx);
      expect(undo.isError).toBeFalsy();
      expect(undo.details?.warnings).toBeUndefined();

      for (const { file, before, restoredLine } of members) {
        const abs = join(cwd, file);
        expect(await readFile(abs, "utf-8")).toBe(before);
        expect(await activeLeaseHashes(abs)).toEqual(Array(3).fill(snapshotHashFor(before)));
        const served = getServed(await loadHashStore(), TEST_SESSION_ID, abs);
        expect(served).toHaveLength(3);
        const anchor = diffAnchorFor(diffSection(undo.details?.diff, file), restoredLine);
        expect(served[1]).toBe(anchor);
        const editResult = await editTool.execute(
          `edit-${file}`,
          {
            file,
            edits: [{ at: "in-place", anchor_from: anchor, anchor_to: anchor, text: "edited" }],
          },
          undefined,
          undefined,
          ctx,
        );
        expect(editResult.isError).toBeFalsy();
        expect(getText(editResult)).toContain("Successfully edited");
        expect(await readFile(abs, "utf-8")).toBe("aaa\nedited\nccc\n");
      }
    });
  });

  it("a same-epoch pin is reused, allocating no line_id", async () => {
    await withTempFile("s.txt", POST, async ({ cwd }) => {
      const abs = join(cwd, "s.txt");
      await plantPinnedUndo(abs, snapshotHashFor(PRE));
      const store = await loadHashStore();
      const allocatedBefore = counterOf(abs, store);

      const { getTool, ctx } = setupIntegrationTest(cwd);
      await getTool("undo_last_edit").execute("u1", { path: "s.txt" }, undefined, undefined, ctx);

      expect(await readFile(abs, "utf-8")).toBe(PRE);
      expect(counterOf(abs, store)).toBe(allocatedBefore);
    });
  });
});
