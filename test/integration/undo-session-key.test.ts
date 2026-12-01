/**
 * #364 T1 prefactor — the undo row carries its owning session.
 *
 * `file_undo` is keyed by `path` alone, so two sessions that edit the same file share one undo
 * row. This ticket only PERSISTS the owner (`session_id`) and threads it through the seams; reads
 * and deletes still filter by `path` alone, and the schema flip is #365. The assertions are
 * therefore about the stored column, not about filtering.
 */
// Ref: docs/adr/0021-undo-is-session-scoped-and-content-versioned.md

import { writeFile } from "fs/promises";
import { join } from "path";

import { describe, expect, it } from "vitest";

import { saveUndo } from "../../src/edit-undo.js";
import { resolveTarget } from "../../src/fs-write.js";
import { loadHashStore, type HashStore } from "../../src/hash-store.js";
import {
  anchorRows,
  extractHash,
  getText,
  setupIntegrationTest,
  TEST_SESSION_ID,
  withTempFile,
} from "../support/fixtures";

const ORIGINAL = "first line\nsecond line\nthird line\n";

function sessionIdOf(store: HashStore, path: string): string | null | undefined {
  const row = store.db.prepare("SELECT session_id FROM file_undo WHERE path = ?").get(path) as
    | { session_id: string | null }
    | undefined;
  return row?.session_id;
}

describe("file_undo.session_id (#364 prefactor)", () => {
  it("persists the owning session after a read and a successful edit", async () => {
    await withTempFile("undo_session.txt", ORIGINAL, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const read = await readTool.execute(
        "r1",
        { file: "undo_session.txt" },
        undefined,
        undefined,
        ctx,
      );
      const line2Hash = extractHash(anchorRows(getText(read))[1]!);

      await editTool.execute(
        "e1",
        {
          file: "undo_session.txt",
          edits: [{ anchor_from: line2Hash, anchor_to: line2Hash, text: "second line edited" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const store = await loadHashStore();
      expect(sessionIdOf(store, await resolveTarget(path))).toBe(TEST_SESSION_ID);
    });
  });

  it("leaves session_id NULL for a legacy-shaped write with no session", async () => {
    await withTempFile("undo_session_a.txt", ORIGINAL, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const read = await readTool.execute(
        "r1",
        { file: "undo_session_a.txt" },
        undefined,
        undefined,
        ctx,
      );
      const line2Hash = extractHash(anchorRows(getText(read))[1]!);
      await editTool.execute(
        "e1",
        {
          file: "undo_session_a.txt",
          edits: [{ anchor_from: line2Hash, anchor_to: line2Hash, text: "second line edited" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const unownedPath = join(cwd, "undo_session_b.txt");
      await writeFile(unownedPath, "b\n", "utf-8");
      await saveUndo(unownedPath, {
        content: "b\n",
        bom: "",
        originalEnding: "\n",
        hashes: ["aaaa"],
        resultContent: "b edited\n",
      });

      const store = await loadHashStore();
      expect(sessionIdOf(store, await resolveTarget(path))).toBe(TEST_SESSION_ID);
      expect(sessionIdOf(store, await resolveTarget(unownedPath))).toBeNull();
    });
  });
});
