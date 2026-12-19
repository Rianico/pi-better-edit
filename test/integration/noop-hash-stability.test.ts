import { describe, expect, it } from "vitest";
import { readFile } from "fs/promises";
import { withTempFile, setupIntegrationTest, getText, extractHash } from "../support/fixtures";

function hashOf(text: string, content: string): string {
  return extractHash(text.split("\n").find((l) => l.includes(`│${content}`))!);
}

describe("noop edit hash stability", () => {
  it("keeps the edited line hash unchanged after a pure noop edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const r1 = getText(
        await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      const hashBefore = hashOf(r1, "bbb");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashBefore, anchor_to: hashBefore, text: "bbb" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("No changes made");

      const r2 = getText(
        await readTool.execute("r2", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      expect(hashOf(r2, "bbb")).toBe(hashBefore);
    });
  });

  it("keeps hashes stable across repeated noop edits", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const r1 = getText(
        await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      const hashBefore = hashOf(r1, "bbb");

      for (let i = 0; i < 2; i++) {
        await editTool.execute(
          `e${i}`,
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashBefore, anchor_to: hashBefore, text: "bbb" },
            ],
          },
          undefined,
          undefined,
          ctx,
        );
      }

      const r2 = getText(
        await readTool.execute("r2", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      expect(hashOf(r2, "bbb")).toBe(hashBefore);
    });
  });

  it("keeps the noop line hash stable when a real edit follows", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const r1 = getText(
        await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      const bbbHash = hashOf(r1, "bbb");
      const dddHash = hashOf(r1, "ddd");

      const noop = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: bbbHash, anchor_to: bbbHash, text: "bbb" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(noop)).toContain("No changes made");

      const result = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: dddHash, anchor_to: dddHash, text: "DDD" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");

      const r2 = getText(
        await readTool.execute("r2", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      expect(hashOf(r2, "bbb")).toBe(bbbHash);
      expect(hashOf(r2, "DDD")).not.toBe(dddHash);
    });
  });

  it("keeps original anchors usable after a noop edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const r1 = getText(
        await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx),
      );
      const hashBefore = hashOf(r1, "bbb");

      const noop = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashBefore, anchor_to: hashBefore, text: "bbb" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(noop)).toContain("No changes made");

      const followUp = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashBefore, anchor_to: hashBefore, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
    });
  });
});
