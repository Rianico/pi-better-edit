/**
 * #365 — undo is session-scoped. One `(session_id, path)` row per session, depth 1, gated on exact
 * bytes: a session undoes only its own last edit, a peer's edit turns the pop into `E_UNDO_STALE`
 * rather than a revert of someone else's work, a session that never edited the path has no history,
 * the key survives a store reopen, and a legacy `(NULL, path)` row is never adopted.
 */
// Ref: docs/adr/0021-undo-is-session-scoped-and-content-versioned.md

import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { createLifecycleHooks, type ToolContext } from "../../src/lifecycle-hooks/index.js";
import { clearUndo } from "../../src/edit-undo.js";
import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store.js";
import { resolveTarget } from "../../src/fs-write.js";
import {
  anchorRows,
  extractHash,
  getText,
  setupIntegrationTest,
  withTempFile,
} from "../support/fixtures";

const ORIGINAL = "first line\nsecond line\nthird line\n";
const AFTER_A = "first line\nsecond line edited\nthird line\n";
const AFTER_B = "first line\nsecond line edited\nthird line edited\n";

type Ctx = ToolContext;
type Tool = {
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: unknown,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>;
};

function ctxFor(cwd: string, id: string): Ctx {
  return { cwd, ui: { notify() {} }, sessionManager: { getSessionId: () => id } };
}

async function serve(readTool: Tool, ctx: Ctx, file: string): Promise<string[]> {
  const read = await readTool.execute("read", { file }, undefined, undefined, ctx);
  return anchorRows(getText(read)).map(extractHash);
}

async function editLine(
  editTool: Tool,
  ctx: Ctx,
  file: string,
  anchor: string,
  text: string,
): Promise<void> {
  await editTool.execute(
    "edit",
    { file, edits: [{ at: "in-place", anchor_from: anchor, anchor_to: anchor, text }] },
    undefined,
    undefined,
    ctx,
  );
}

async function undoPath(undoTool: Tool, ctx: Ctx, file: string) {
  return await undoTool.execute("undo", { path: file }, undefined, undefined, ctx);
}

function undoRowCount(store: HashStore, path: string, sessionId: string | null): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM file_undo WHERE path = ? AND session_id IS ?")
    .get(path, sessionId) as { n: number };
  return row.n;
}

function insertLegacyUndoRow(store: HashStore, path: string): void {
  store.db
    .prepare(
      "INSERT INTO file_undo " +
        "(path, session_id, content, bom, ending, effective_ending, pre_image_mixed, hashes, " +
        "result_content, snapshot_hash, transaction_id, raw_pre, anchor_generation, updated_at) " +
        "VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?)",
    )
    .run(path, "legacy pre\n", "", "\n", "\n", 0, '["abcc","deff"]', "legacy result\n", 1);
}

describe("undo_last_edit — session scope (#365)", () => {
  it("undoes the calling session's own edit and restores the original bytes", async () => {
    await withTempFile("scope_owner.txt", ORIGINAL, async ({ cwd, path }) => {
      const { readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-owner-A");

      const rows = await serve(readTool, sessionA, "scope_owner.txt");
      await editLine(editTool, sessionA, "scope_owner.txt", rows[1]!, "second line edited");
      expect(await readFile(path, "utf-8")).toBe(AFTER_A);

      const undo = await undoPath(undoTool, sessionA, "scope_owner.txt");
      expect(undo.isError).toBeFalsy();
      expect(await readFile(path, "utf-8")).toBe(ORIGINAL);
    });
  });

  it("refuses to revert a peer's edit, and the peer keeps its own undo", async () => {
    await withTempFile("scope_peer.txt", ORIGINAL, async ({ cwd, path }) => {
      const { readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-peer-A");
      const sessionB = ctxFor(cwd, "scope-peer-B");

      const rowsA = await serve(readTool, sessionA, "scope_peer.txt");
      await editLine(editTool, sessionA, "scope_peer.txt", rowsA[1]!, "second line edited");
      expect(await readFile(path, "utf-8")).toBe(AFTER_A);

      const rowsB = await serve(readTool, sessionB, "scope_peer.txt");
      await editLine(editTool, sessionB, "scope_peer.txt", rowsB[2]!, "third line edited");
      expect(await readFile(path, "utf-8")).toBe(AFTER_B);

      const aUndo = await undoPath(undoTool, sessionA, "scope_peer.txt");
      expect(aUndo.isError).toBe(true);
      expect(getText(aUndo)).toMatch(/E_UNDO_STALE/);
      expect(await readFile(path, "utf-8")).toBe(AFTER_B);
      const target = await resolveTarget(path);
      const store = await loadHashStore();
      expect(undoRowCount(store, target, "scope-peer-A"), "a conflict keeps the entry").toBe(1);

      const bUndo = await undoPath(undoTool, sessionB, "scope_peer.txt");
      expect(bUndo.isError).toBeFalsy();
      expect(await readFile(path, "utf-8")).toBe(AFTER_A);

      const aRetry = await undoPath(undoTool, sessionA, "scope_peer.txt");
      expect(aRetry.isError).toBeFalsy();
      expect(await readFile(path, "utf-8")).toBe(ORIGINAL);
    });
  });

  it("reports no history for a session that never edited the path", async () => {
    await withTempFile("scope_empty.txt", ORIGINAL, async ({ cwd, path }) => {
      const { readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-empty-A");
      const sessionC = ctxFor(cwd, "scope-empty-C");

      const rowsA = await serve(readTool, sessionA, "scope_empty.txt");
      await editLine(editTool, sessionA, "scope_empty.txt", rowsA[1]!, "second line edited");
      await serve(readTool, sessionC, "scope_empty.txt");

      const undo = await undoPath(undoTool, sessionC, "scope_empty.txt");
      expect(undo.isError).toBe(true);
      expect(getText(undo)).toContain("No undo history");
      expect(await readFile(path, "utf-8")).toBe(AFTER_A);
    });
  });

  it("keeps the entry across a store shutdown and reopen under the same session key", async () => {
    await withTempFile("scope_resume.txt", ORIGINAL, async ({ cwd, path }) => {
      const first = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-resume-A");

      const rows = await serve(first.readTool, sessionA, "scope_resume.txt");
      await editLine(first.editTool, sessionA, "scope_resume.txt", rows[1]!, "second line edited");
      expect(await readFile(path, "utf-8")).toBe(AFTER_A);

      shutdownHashStore();

      const reopened = setupIntegrationTest(cwd);
      const undo = await undoPath(reopened.undoTool, sessionA, "scope_resume.txt");
      expect(undo.isError).toBeFalsy();
      expect(await readFile(path, "utf-8")).toBe(ORIGINAL);
    });
  });

  it("never adopts a legacy NULL-session row, and its own edit still undoes", async () => {
    await withTempFile("scope_legacy.txt", ORIGINAL, async ({ cwd, path }) => {
      const { readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-legacy-A");

      const rows = await serve(readTool, sessionA, "scope_legacy.txt");
      const target = await resolveTarget(path);
      const store = await loadHashStore();
      insertLegacyUndoRow(store, target);

      const refused = await undoPath(undoTool, sessionA, "scope_legacy.txt");
      expect(refused.isError).toBe(true);
      expect(getText(refused)).toContain("No undo history");
      expect(await readFile(path, "utf-8")).toBe(ORIGINAL);

      await editLine(editTool, sessionA, "scope_legacy.txt", rows[1]!, "second line edited");
      expect(undoRowCount(store, target, null)).toBe(1);
      expect(undoRowCount(store, target, "scope-legacy-A")).toBe(1);

      const undo = await undoPath(undoTool, sessionA, "scope_legacy.txt");
      expect(undo.isError).toBeFalsy();
      expect(await readFile(path, "utf-8")).toBe(ORIGINAL);
      expect(undoRowCount(store, target, null)).toBe(1);
    });
  });

  it("keeps the entry when a peer writes byte-identical bytes", async () => {
    await withTempFile("scope_identical.txt", ORIGINAL, async ({ cwd, path }) => {
      const { readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-identical-A");

      const rows = await serve(readTool, sessionA, "scope_identical.txt");
      await editLine(editTool, sessionA, "scope_identical.txt", rows[1]!, "second line edited");

      await writeFile(path, AFTER_A, "utf-8");

      const undo = await undoPath(undoTool, sessionA, "scope_identical.txt");
      expect(undo.isError).toBeFalsy();
      expect(await readFile(path, "utf-8")).toBe(ORIGINAL);
    });
  });

  it("scopes a write hook's undo clear to the writing session", async () => {
    await withTempFile("scope_write.txt", ORIGINAL, async ({ cwd, path }) => {
      const { readTool, editTool } = setupIntegrationTest(cwd);
      const sessionA = ctxFor(cwd, "scope-write-A");
      const sessionB = ctxFor(cwd, "scope-write-B");

      const rows = await serve(readTool, sessionA, "scope_write.txt");
      await editLine(editTool, sessionA, "scope_write.txt", rows[1]!, "second line edited");
      const target = await resolveTarget(path);
      const store = await loadHashStore();

      const hooks = createLifecycleHooks({
        clearUndo,
        loadFileKindAndText: async () => ({ kind: "binary", description: "bin" }),
      });
      const writeEvent = {
        toolName: "write",
        isError: false,
        input: { path: "scope_write.txt" },
        content: [],
      };

      await hooks.onWrite(writeEvent, sessionB);
      expect(undoRowCount(store, target, "scope-write-A"), "a peer write keeps it").toBe(1);

      await hooks.onWrite(writeEvent, sessionA);
      expect(undoRowCount(store, target, "scope-write-A"), "own write clears it").toBe(0);
    });
  });
});
