/**
 * #364 T1 prefactor — the undo row carries its owning session.
 *
 * `file_undo` is keyed by `(session_id, path)` (#365), so the owner column is the key half, not a
 * label: this pins that an ordinary edit through the tool pipeline stores the calling session.
 */
// Ref: docs/adr/0021-undo-is-session-scoped-and-content-versioned.md

import { describe, expect, it } from "vitest";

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
          edits: [
            {
              at: "in-place",
              anchor_from: line2Hash,
              anchor_to: line2Hash,
              text: "second line edited",
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const store = await loadHashStore();
      expect(sessionIdOf(store, await resolveTarget(path))).toBe(TEST_SESSION_ID);
    });
  });
});
