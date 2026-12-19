import { describe, expect, it } from "vitest";
import { withTempFile, setupIntegrationTest, anchorRows } from "../support/fixtures";

describe("strict hashline tool loop", () => {
  it("supports read -> fresh edit -> target-lost rejection -> retry with fresh anchor", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const firstText = firstRead.content[0].text as string;
      const betaRef = firstText
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await expect(
        editTool.execute(
          "e2",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA-AGAIN" },
            ],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/\[MODEL\] \[E_TARGET_LOST\].*sample\.ts/);

      const secondRead = await readTool.execute(
        "r2",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const secondText = secondRead.content[0].text as string;
      const freshRef = secondText
        .split("\n")
        .find((line: string) => line.includes("│BETA"))!
        .split("│")[0]!;

      await editTool.execute(
        "e3",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: freshRef, anchor_to: freshRef, text: "BETA-AGAIN" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
    });
  });

  it("seeds content into an empty file via the empty-line hash", async () => {
    await withTempFile("empty.ts", "", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const readResult = await readTool.execute(
        "r1",
        { file: "empty.ts" },
        undefined,
        undefined,
        ctx,
      );
      const emptyHash = anchorRows(readResult.content[0].text)[0]!.split("│")[0]!;
      expect(emptyHash).toMatch(/^[A-Za-z0-9]{4}$/);

      await editTool.execute(
        "e1",
        {
          file: "empty.ts",
          edits: [
            { at: "in-place", anchor_from: emptyHash, anchor_to: emptyHash, text: "first\nsecond" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const { readFile } = await import("fs/promises");
      expect(await readFile(path, "utf-8")).toBe("first\nsecond");
    });
  });
});

describe("CRLF line ending preservation", () => {
  it("preserves CRLF line endings after edit", async () => {
    await withTempFile("crlf.ts", "alpha\r\nbeta\r\ngamma\r\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const readResult = await readTool.execute(
        "r1",
        { file: "crlf.ts" },
        undefined,
        undefined,
        ctx,
      );
      const betaRef = readResult.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;

      await editTool.execute(
        "e1",
        {
          file: "crlf.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const { readFile } = await import("fs/promises");
      const content = await readFile(path, "utf-8");
      expect(content).toBe("alpha\r\nBETA\r\ngamma\r\n");
      expect(content).toContain("\r\n");
      expect(content).not.toMatch(/[^\r]\n/);
    });
  });

  it("preserves LF line endings after edit (no CRLF introduced)", async () => {
    await withTempFile("lf.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const readResult = await readTool.execute("r1", { file: "lf.ts" }, undefined, undefined, ctx);
      const betaRef = readResult.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;

      await editTool.execute(
        "e1",
        {
          file: "lf.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const { readFile } = await import("fs/promises");
      const content = await readFile(path, "utf-8");
      expect(content).toBe("alpha\nBETA\ngamma\n");
      expect(content).not.toContain("\r");
    });
  });
});

describe("UTF-8 BOM handling", () => {
  it("strips the BOM for display and restores it on write", async () => {
    await withTempFile("bom.ts", "alpha\nbeta\n", async ({ cwd, path }) => {
      const { readFile, writeFile } = await import("fs/promises");
      await writeFile(path, "\uFEFFalpha\nbeta\n", "utf-8");

      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const readResult = await readTool.execute(
        "r1",
        { file: "bom.ts" },
        undefined,
        undefined,
        ctx,
      );
      expect(readResult.content[0].text).not.toContain("\uFEFF");
      const betaRef = readResult.content[0].text
        .split("\n")
        .find((line: string) => line.includes("│beta"))!
        .split("│")[0]!;

      await editTool.execute(
        "e1",
        {
          file: "bom.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const content = await readFile(path, "utf-8");
      expect(content).toBe("\uFEFFalpha\nBETA\n");
    });
  });
});
