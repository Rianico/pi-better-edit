import { describe, expect, it, vi } from "vitest";
import { readFile, writeFile, rm } from "fs/promises";
import { join } from "path";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store";
import { getSnapshot } from "../../src/snapshot-store";
import * as undoStoreModule from "../../src/undo-store";
import * as fsWriteModule from "../../src/fs-write";
import * as editUndoModule from "../../src/edit-undo";
import {
  withTempFile,
  setupIntegrationTest,
  useTestHome,
  getText,
  testSessionManager,
} from "../support/fixtures";
import register from "../../index";

useTestHome();

describe("undo_last_edit", () => {
  it("returns error when there is no undo history", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const undo = getTool("undo_last_edit");

      const result = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      expect(result.isError).toBe(true);
      expect(getText(result)).toMatch(/no undo history/i);
    });
  });

  it("restores file content after a single-line edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const afterEdit = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(afterEdit).toBe("aaa\nBBB\nccc\n");

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      expect(undoResult.isError).toBeFalsy();
      expect(getText(undoResult)).toMatch(/undone last edit/i);

      const afterUndo = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(afterUndo).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("undo refuses the removed file_path alias", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const undo = getTool("undo_last_edit");

      await expect(
        undo.execute("u1", { file_path: "sample.ts" }, undefined, undefined, ctx),
      ).rejects.toThrow();
    });
  });

  it("reports the restored changed range in details metrics", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      expect(undoResult.details.metrics.changed_lines).toEqual({
        first: 2,
        last: 2,
      });
    });
  });

  it("exposes the undo diff in details with the restored hashes", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      const diff = undoResult.details?.diff as string | undefined;
      expect(diff).toBeDefined();
      const postHashes = await lineHashes("aaa\nBBB\nccc\n", join(cwd, "sample.ts"));
      expect(diff).toContain(`-${postHashes[1]}│BBB`);
      expect(diff).toContain(`+${hashes[1]}│bbb`);
    });
  });

  it("reports correct line counts for an addition", async () => {
    await withTempFile("sample.ts", "aaa\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB\nB2" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      const text = getText(undoResult);
      expect(text).toMatch(/removed 2 line/i);
      expect(text).toMatch(/restored 1 line/i);
    });
  });

  it("reports correct line counts for a deletion", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      const text = getText(undoResult);
      expect(text).toMatch(/restored 1 line/i);
      expect(text).toMatch(/removed 0 line/i);
    });
  });

  it("reports correct line counts for a mixed edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: hashes[1]!,
              anchor_to: hashes[2]!,
              text: `XXX\nYYY\nZZZ`,
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      const text = getText(undoResult);
      expect(text).toMatch(/removed 3 line/i);
      expect(text).toMatch(/restored 2 line/i);
    });
  });

  it("restores hash store snapshot after undo", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);

      const store = await loadHashStore();
      const absPath = join(cwd, "sample.ts");
      const undoHashes = getSnapshot(store, absPath, "aaa\nbbb\nccc\n");
      expect(undoHashes).toBeDefined();
    });
  });

  it("undo survives a hash-store shutdown (persisted undo)", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      shutdownHashStore();

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undoResult.isError).toBeFalsy();
      expect(getText(undoResult)).toMatch(/undone last edit/i);

      const content = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(content).toBe("aaa\nbbb\nccc\n");
    });
  });
  it("refuses the edit when undo persistence fails, leaving the file unchanged", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const spy = vi.spyOn(undoStoreModule, "writeUndo").mockImplementation(() => {
        throw new Error("store down");
      });
      try {
        await expect(
          editTool.execute(
            "e1",
            {
              file: "sample.ts",
              edits: [
                { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
              ],
            },
            undefined,
            undefined,
            ctx,
          ),
        ).rejects.toThrow(/E_UNDO_UNAVAILABLE/);
      } finally {
        spy.mockRestore();
      }

      const content = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(content).toBe("aaa\nbbb\nccc\n");

      const retry = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(retry.content[0].text).toContain("Successfully edited");
    });
  });
  it("restores the previous undo record when the file write fails", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const first = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(first.content[0].text).toContain("Successfully edited");

      const spy = vi
        .spyOn(fsWriteModule, "writeAtomic")
        .mockRejectedValueOnce(new Error("disk full"));
      try {
        await expect(
          editTool.execute(
            "e2",
            {
              file: "sample.ts",
              edits: [
                { at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "CCC" },
              ],
            },
            undefined,
            undefined,
            ctx,
          ),
        ).rejects.toThrow("disk full");
      } finally {
        spy.mockRestore();
      }

      expect(await readFile(join(cwd, "sample.ts"), "utf-8")).toBe("aaa\nBBB\nccc\n");

      const undone = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undone.isError).toBeFalsy();
      expect(getText(undone)).toContain("Undone last edit");
      expect(await readFile(join(cwd, "sample.ts"), "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });
  it("clears the new undo record when the file write fails and there was no previous undo", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const spy = vi
        .spyOn(fsWriteModule, "writeAtomic")
        .mockRejectedValueOnce(new Error("disk full"));
      try {
        await expect(
          editTool.execute(
            "e1",
            {
              file: "sample.ts",
              edits: [
                { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
              ],
            },
            undefined,
            undefined,
            ctx,
          ),
        ).rejects.toThrow("disk full");
      } finally {
        spy.mockRestore();
      }

      const second = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(second.isError).toBe(true);
      expect(getText(second)).toMatch(/no undo history/i);
    });
  });
  it("restores the previous undo record when the edit is aborted after the undo record is persisted", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const first = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(first.content[0].text).toContain("Successfully edited");

      const controller = new AbortController();
      const realSaveUndo = editUndoModule.saveUndo;
      const spy = vi
        .spyOn(editUndoModule, "saveUndo")
        .mockImplementationOnce(async (path, entry, sessionKey) => {
          const result = await realSaveUndo(path, entry, sessionKey);
          controller.abort();
          return result;
        });
      try {
        await expect(
          editTool.execute(
            "e2",
            {
              file: "sample.ts",
              edits: [
                { at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "CCC" },
              ],
            },
            controller.signal,
            undefined,
            ctx,
          ),
        ).rejects.toThrow("Operation aborted");
      } finally {
        spy.mockRestore();
      }

      expect(await readFile(join(cwd, "sample.ts"), "utf-8")).toBe("aaa\nBBB\nccc\n");

      const undone = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undone.isError).toBeFalsy();
      expect(getText(undone)).toContain("Undone last edit");
      expect(await readFile(join(cwd, "sample.ts"), "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });
  it("second undo call returns error (undo clears after use)", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const first = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(first.isError).toBeFalsy();

      const second = await undo.execute("u2", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(second.isError).toBe(true);
      expect(getText(second)).toMatch(/no undo history/i);
    });
  });

  it("undo works after flat-mode edit", async () => {
    await withTempFile("sample.ts", "line1\nline2\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("line1\nline2\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "LINE1" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const afterEdit = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(afterEdit).toBe("LINE1\nline2\n");

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undoResult.isError).toBeFalsy();

      const afterUndo = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(afterUndo).toBe("line1\nline2\n");
    });
  });

  it("refuses to undo when the file was file modified after edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await writeFile(join(cwd, "sample.ts"), "aaa\nEXTERNAL\nccc\n", "utf-8");

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undoResult.isError).toBe(true);
      expect(getText(undoResult)).toMatch(/\[MODEL\] \[E_UNDO_STALE\]/);
      expect(getText(undoResult)).toMatch(/file changed since your last edit/i);

      const content = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(content).toBe("aaa\nEXTERNAL\nccc\n");

      const second = await undo.execute("u2", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(second.isError).toBe(true);
      expect(getText(second)).toMatch(/E_UNDO_STALE/);
    });
  });

  it("refuses to undo when only line endings changed after the edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await writeFile(join(cwd, "sample.ts"), "aaa\r\nBBB\r\nccc\r\n", "utf-8");

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undoResult.isError).toBe(true);
      expect(getText(undoResult)).toMatch(/E_UNDO_STALE/);

      const content = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(content).toBe("aaa\r\nBBB\r\nccc\r\n");
    });
  });

  it("refuses to undo when only the BOM changed after the edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await writeFile(join(cwd, "sample.ts"), "\uFEFFaaa\nBBB\nccc\n", "utf-8");

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undoResult.isError).toBe(true);
      expect(getText(undoResult)).toMatch(/E_UNDO_STALE/);

      const content = await readFile(join(cwd, "sample.ts"), "utf-8");
      expect(content).toBe("\uFEFFaaa\nBBB\nccc\n");
    });
  });

  it("refuses to undo when the file was deleted after the edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const editTool = getTool("edit");
      const undo = getTool("undo_last_edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await rm(join(cwd, "sample.ts"));

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(undoResult.isError).toBe(true);
      expect(getText(undoResult)).toMatch(/E_UNDO_STALE/);
      expect(getText(undoResult)).toMatch(/no longer exists/i);

      const second = await undo.execute("u2", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(second.isError).toBe(true);
      expect(getText(second)).toMatch(/E_UNDO_STALE/);
    });
  });
});

function makePiWithToolResultCapture() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const tools = new Map<string, any>();
  const pi = {
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
  } as any;
  return { pi, handlers, tools };
}

describe("undo cleared after write", () => {
  it("a successful write clears the undo history for that path", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { pi, handlers, tools } = makePiWithToolResultCapture();
      register(pi);
      const editTool = tools.get("edit")!;
      const undo = tools.get("undo_last_edit")!;
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      await tools.get("read")!.execute("r1", { file: "sample.ts" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      const handler = handlers.get("tool_result")!;
      await handler(
        {
          toolName: "write",
          toolCallId: "w1",
          input: { path: "sample.ts", content: "new\ncontent\n" },
          content: [],
          details: undefined,
          isError: false,
        },
        { cwd, sessionManager: testSessionManager } as any,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);
      expect(undoResult.isError).toBe(true);
      expect(getText(undoResult)).toMatch(/no undo history/i);
    });
  });

  it("a failed write keeps the undo history", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { pi, handlers, tools } = makePiWithToolResultCapture();
      register(pi);
      const editTool = tools.get("edit")!;
      const undo = tools.get("undo_last_edit")!;
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      await tools.get("read")!.execute("r1", { file: "sample.ts" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        { cwd, sessionManager: testSessionManager } as any,
      );

      const handler = handlers.get("tool_result")!;
      await handler(
        {
          toolName: "write",
          toolCallId: "w1",
          input: { path: "sample.ts" },
          content: [],
          details: undefined,
          isError: true,
        },
        { cwd, sessionManager: testSessionManager } as any,
      );

      const undoResult = await undo.execute("u1", { path: "sample.ts" }, undefined, undefined, {
        cwd,
        sessionManager: testSessionManager,
      } as any);
      expect(undoResult.isError).toBeFalsy();
      expect(getText(undoResult)).toMatch(/undone last edit/i);
    });
  });
});
