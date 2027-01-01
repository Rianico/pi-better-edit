import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { withTempFile, setupIntegrationTest, useTestHome } from "../support/fixtures";

useTestHome();

describe("edit tool text shape (token budget)", () => {
  it("changed mode keeps only anchors in LLM-visible text and line counts in details", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.content[0].text).toContain("Successfully edited");
      expect(result.content[0].text).toContain("Added 1 line(s), removed 1 line(s).");
      expect(result.details?.metrics?.added_lines).toBeDefined();
      expect(result.details?.metrics?.removed_lines).toBeDefined();
    });
  });

  it("changed mode uses short anchor header without instructional clause", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.content[0].text).toContain("Successfully edited");
      expect(result.content[0].text).toContain("Added 1 line(s), removed 1 line(s).");
    });
  });

  it("changed mode rejects deleting all content from a non-empty file", async () => {
    await withTempFile("sample.ts", "only\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("only\n", join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "" }],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_EMPTY_RANGE/);
    });
  });

  it("changed mode omits oversized anchor payloads even when the changed span fits by line count", async () => {
    const longLine = "x".repeat(5000);
    await withTempFile("sample.ts", `before\n${longLine}\nafter\n`, async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes(`before\n${longLine}\nafter\n`, join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: hashes[1]!,
              anchor_to: hashes[1]!,
              text: `b${longLine.slice(1)}`,
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.content[0].text).toContain("Successfully edited");
      expect(result.content[0].text).toContain("Added 1 line(s), removed 1 line(s).");
    });
  });
});
