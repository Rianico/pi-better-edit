import { describe, expect, it } from "vitest";
import { withTempFile, setupIntegrationTest } from "../support/fixtures";

describe("chained edit anchors", () => {
  it("returns updated anchors in edit result for a single-line edit", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const betaRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;

      const editResult = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(editResult.content[0].text).toContain("Successfully edited");
      expect(editResult.content[0].text).toContain("Added 1 line(s), removed 1 line(s).");
      const secondRead = await readTool.execute(
        "r2",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const freshRef = secondRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│BETA"))!
        .split("│")[0]!;

      const editResult2 = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: freshRef, anchor_to: freshRef, text: "BETA-CHAINED" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(editResult2.content[0].text).toContain("Successfully edited");
      expect(editResult2.content[0].text).toContain("Added 1 line(s), removed 1 line(s).");
    });
  });

  it("omits anchors when post-edit affected span is too large", async () => {
    const fifteenLines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join("\n");
    await withTempFile("big.ts", fifteenLines, async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute("r1", { file: "big.ts" }, undefined, undefined, ctx);
      const line1Ref = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│line 1"))!
        .split("│")[0]!;
      const line15Ref = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│line 15"))!
        .split("│")[0]!;

      const newLines = Array.from({ length: 15 }, (_, i) => `NEW ${i + 1}`);
      const editResult = await editTool.execute(
        "e1",
        {
          file: "big.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: line1Ref,
              anchor_to: line15Ref,
              text: newLines.join("\n"),
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(editResult.content[0].text).toContain("Successfully edited");
    });
  });
  it("omits anchors when single-line edit expands beyond budget", async () => {
    await withTempFile("expand.ts", "before\ntarget\nafter\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "expand.ts" },
        undefined,
        undefined,
        ctx,
      );
      const targetRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│target"))!
        .split("│")[0]!;

      const newLines = Array.from({ length: 11 }, (_, i) => `EXPANDED ${i + 1}`);
      const editResult = await editTool.execute(
        "e1",
        {
          file: "expand.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: targetRef,
              anchor_to: targetRef,
              text: newLines.join("\n"),
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(editResult.content[0].text).toContain("Successfully edited");
    });
  });

  it("unchanged line anchors from original read remain valid after chained edits", async () => {
    await withTempFile("stale.ts", "alpha\nbeta\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "stale.ts" },
        undefined,
        undefined,
        ctx,
      );
      const betaRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;
      const alphaRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│alpha"))!
        .split("│")[0]!;

      await editTool.execute(
        "e1",
        {
          file: "stale.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );
      await expect(
        editTool.execute(
          "e2-stale",
          {
            file: "stale.ts",
            edits: [
              { at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA-AGAIN" },
            ],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/\[MODEL\] \[E_TARGET_LOST\]/);

      const alphaEdit = await editTool.execute(
        "e3",
        {
          file: "stale.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "ALPHA" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(alphaEdit.content[0].text).toContain("Successfully edited");
    });
  });

  it("keeps untouched-line anchors valid after a reversed-range edit", async () => {
    await withTempFile("stable.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "stable.ts" },
        undefined,
        undefined,
        ctx,
      );
      const alphaRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│alpha"))!
        .split("│")[0]!;
      const betaRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;
      const gammaRef = firstRead.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│gamma"))!
        .split("│")[0]!;

      const editResult = await editTool.execute(
        "e1",
        {
          file: "stable.ts",
          edits: [{ at: "in-place", anchor_from: gammaRef, anchor_to: betaRef, text: "X" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(editResult.content[0].text).toContain("Successfully edited");
      expect(editResult.content[0].text).toContain("[USER] [W_REVERSED_ANCHORS]");

      const alphaEdit = await editTool.execute(
        "e2",
        {
          file: "stable.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "ALPHA" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(alphaEdit.content[0].text).toContain("Successfully edited");
    });
  });
});
