import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "fs/promises";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import {
  withTempFile,
  setupIntegrationTest,
  useTestHome,
  getText,
  extractHash,
} from "../support/fixtures";

useTestHome();

describe("drift notices for changed served territory outside the edit range", () => {
  it("appends a drift notice with the current drifted content; the notice rows verify cleanly in a follow-up edit", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const alphaRef = extractHash(text.split("\n").find((l: string) => l.includes("│alpha"))!);

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA\n", "utf-8");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "A" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const resultText = getText(result);
      expect(resultText).toContain("Successfully edited");
      expect(resultText).not.toContain("drift:");
      const driftNotice = (result as any).details?.driftNotice ?? "";
      expect(driftNotice).toContain("drift:");
      const driftRow = driftNotice
        .split("\n")
        .find((l: string) => /^[A-Za-z0-9]{4}│DELTA$/.test(l));
      expect(driftRow).toBeDefined();

      const deltaRef = extractHash(driftRow!);
      const followUp = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: deltaRef, anchor_to: deltaRef, text: "D" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("A\nbeta\ngamma\nD\n");
    });
  });

  it("reports drift on a noop edit", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const alphaRef = extractHash(text.split("\n").find((l: string) => l.includes("│alpha"))!);

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA\n", "utf-8");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "alpha" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const resultText = getText(result);
      expect(resultText).toContain("No changes made");
      expect(resultText).not.toContain("drift:");
      const driftNotice = (result as any).details?.driftNotice ?? "";
      expect(driftNotice).toContain("drift:");
      const currentHashes = await lineHashes("alpha\nbeta\ngamma\nDELTA\n", path);
      expect(driftNotice).toContain(`${currentHashes[3]}│DELTA`);
    });
  });

  it("emits a one-line pointer for already-reported drift instead of re-serving rows", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const alphaRef = extractHash(text.split("\n").find((l: string) => l.includes("│alpha"))!);

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA\n", "utf-8");
      const first = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "alpha" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect((first as any).details?.driftNotice ?? "").toContain("drift:");
      expect((first as any).details?.driftNotice ?? "").toContain("│DELTA");
      expect(getText(first)).not.toContain("drift:");

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA2\n", "utf-8");
      const second = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "alpha" }],
        },
        undefined,
        undefined,
        ctx,
      );
      const secondText = getText(second);
      const secondDrift = (second as any).details?.driftNotice ?? "";
      expect(secondDrift).toContain("already reported");
      expect(secondText).not.toContain("already reported");
      expect(secondDrift).not.toContain("│DELTA2");
      expect(
        secondDrift.split("\n").filter((l: string) => /^[A-Za-z0-9]{4}│/.test(l)),
      ).toHaveLength(0);
      expect(await readFile(path, "utf-8")).toBe("alpha\nbeta\ngamma\nDELTA2\n");
    });
  });

  it("a read re-serves the lines and resets the pointer to a full notice on the next episode", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const alphaRef = extractHash(
        getText(firstRead)
          .split("\n")
          .find((l: string) => l.includes("│alpha"))!,
      );
      const gammaRef = extractHash(
        getText(firstRead)
          .split("\n")
          .find((l: string) => l.includes("│gamma"))!,
      );

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA\n", "utf-8");
      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "alpha" }],
        },
        undefined,
        undefined,
        ctx,
      );

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA2\n", "utf-8");
      const second = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "alpha" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect((second as any).details?.driftNotice ?? "").toContain("already reported");
      expect(getText(second)).not.toContain("already reported");

      await readTool.execute("r2", { file: "sample.ts" }, undefined, undefined, ctx);

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA3\n", "utf-8");
      const third = await editTool.execute(
        "e3",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: gammaRef, anchor_to: gammaRef, text: "gamma" }],
        },
        undefined,
        undefined,
        ctx,
      );
      const thirdText = getText(third);
      const thirdDrift = (third as any).details?.driftNotice ?? "";
      expect(thirdDrift).toContain("drift:");
      expect(thirdDrift).toContain("│DELTA3");
      expect(thirdDrift).not.toContain("already reported");
      expect(thirdText).not.toContain("drift:");
    });
  });

  it("keeps drift inside the range on the reject path with no drift notice", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const alphaRef = extractHash(text.split("\n").find((l: string) => l.includes("│alpha"))!);
      const gammaRef = extractHash(text.split("\n").find((l: string) => l.includes("│gamma"))!);

      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      let rejected: Error | undefined;
      try {
        await editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: gammaRef, text: "X" }],
          },
          undefined,
          undefined,
          ctx,
        );
      } catch (error) {
        rejected = error as Error;
      }
      expect(rejected).toBeDefined();
      expect(rejected!.message).toMatch(/E_STALE_RANGE/);
      expect(rejected!.message).not.toContain("Drift notice");
      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\n");
    });
  });

  it("tolerates an external positional shift above the range — unchanged shifted lines do not appear as drifted", async () => {
    await withTempFile(
      "sample.ts",
      "l0\nl1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n",
      async ({ cwd, path }) => {
        const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

        const firstRead = await readTool.execute(
          "r1",
          { file: "sample.ts" },
          undefined,
          undefined,
          ctx,
        );
        const l4Ref = extractHash(
          getText(firstRead)
            .split("\n")
            .find((l: string) => l.includes("│l4"))!,
        );

        await writeFile(path, "l0\nl1\nl4\nl5\nl6\nl7\nl8\nl9\n", "utf-8");

        const result = await editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [{ at: "in-place", anchor_from: l4Ref, anchor_to: l4Ref, text: "R" }],
          },
          undefined,
          undefined,
          ctx,
        );

        const resultText = getText(result);
        expect(resultText).toContain("Successfully edited");
        expect(resultText).not.toContain("drift:");
        const notice = ((result as any).details?.driftNotice ?? "").split("drift:")[1] ?? "";
        expect(notice).toContain("2 line(s)");
        expect(notice.match(/^[A-Za-z0-9]{4}│R$/gm)).toHaveLength(1);
        expect(notice).toMatch(/^[A-Za-z0-9]{4}│l1$/m);
        expect(notice).toMatch(/^[A-Za-z0-9]{4}│l5$/m);
        expect(notice).not.toMatch(/│l[23]/);
        expect(await readFile(path, "utf-8")).toBe("l0\nl1\nR\nl5\nl6\nl7\nl8\nl9\n");
      },
    );
  });

  it("undo_last_edit results never carry a drift notice", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd, path }) => {
      const { getTool, ctx } = setupIntegrationTest(cwd);
      const readTool = getTool("read");
      const editTool = getTool("edit");
      const undoTool = getTool("undo_last_edit");

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const alphaRef = extractHash(text.split("\n").find((l: string) => l.includes("│alpha"))!);

      await writeFile(path, "alpha\nbeta\ngamma\nDELTA\n", "utf-8");
      const edited = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "A" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect((edited as any).details?.driftNotice ?? "").toContain("drift:");
      expect(getText(edited)).not.toContain("drift:");

      const undone = await undoTool.execute("u1", { path: "sample.ts" }, undefined, undefined, ctx);
      expect(getText(undone)).toContain("Undone last edit on sample.ts.");
      expect(getText(undone)).not.toContain("Drift notice");
      expect(await readFile(path, "utf-8")).toBe("alpha\nbeta\ngamma\nDELTA\n");
    });
  });
  it("plans drift from a sparse windowed serve mirror so unserved positions never drift", async () => {
    await withTempFile("sample.ts", "l0\nl1\nl2\nl3\nl4\nl5\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const firstRead = await readTool.execute(
        "r1",
        {
          file: "sample.ts",
          windows: [
            { offset: 1, limit: 1 },
            { offset: 4, limit: 1 },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const l0Ref = extractHash(text.split("\n").find((l: string) => l.includes("│l0"))!);

      await writeFile(path, "l0\nl1\nl2\nL3\nl4\nl5\n", "utf-8");
      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: l0Ref, anchor_to: l0Ref, text: "A" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");
      expect(getText(result)).not.toContain("drift:");
      const driftNotice = (result as any).details?.driftNotice ?? "";
      expect(driftNotice).toContain("1 line(s)");
      expect(driftNotice).toMatch(/^[A-Za-z0-9]{4}│L3$/m);
      expect(driftNotice).not.toContain("2 line(s)");
      expect(await readFile(path, "utf-8")).toBe("A\nl1\nl2\nL3\nl4\nl5\n");
    });
  });

  it("ignores an external change at an unserved position on a sparse serve mirror", async () => {
    await withTempFile("sample.ts", "l0\nl1\nl2\nl3\nl4\nl5\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts", windows: [{ offset: 1, limit: 1 }] },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(firstRead);
      const l0Ref = extractHash(text.split("\n").find((l: string) => l.includes("│l0"))!);

      await writeFile(path, "l0\nl1\nl2\nl3\nL4\nl5\n", "utf-8");
      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: l0Ref, anchor_to: l0Ref, text: "A" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");
      expect((result as any).details?.driftNotice).toBeUndefined();
      expect(await readFile(path, "utf-8")).toBe("A\nl1\nl2\nl3\nL4\nl5\n");
    });
  });

  it("shows the before/after lines around the drifted content and serves the context rows for follow-up edits", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);

      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const alphaRef = extractHash(
        getText(firstRead)
          .split("\n")
          .find((l: string) => l.includes("│alpha"))!,
      );

      await writeFile(path, "alpha\nbeta\nGAMMA\ndelta\n", "utf-8");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: alphaRef, text: "A" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const resultText = getText(result);
      expect(resultText).toContain("Successfully edited");
      expect(resultText).not.toContain("drift:");
      const driftNotice = (result as any).details?.driftNotice ?? "";
      expect(driftNotice).toContain("drift:");

      const betaRow = driftNotice.split("\n").find((l: string) => /^[A-Za-z0-9]{4}│beta$/.test(l));
      const gammaRow = driftNotice
        .split("\n")
        .find((l: string) => /^[A-Za-z0-9]{4}│GAMMA$/.test(l));
      const deltaRow = driftNotice
        .split("\n")
        .find((l: string) => /^[A-Za-z0-9]{4}│delta$/.test(l));
      expect(betaRow).toBeDefined();
      expect(gammaRow).toBeDefined();
      expect(deltaRow).toBeDefined();
      const notice = driftNotice.split("drift:")[1] ?? "";
      expect(notice.indexOf(betaRow!)).toBeLessThan(notice.indexOf(gammaRow!));
      expect(notice.indexOf(gammaRow!)).toBeLessThan(notice.indexOf(deltaRow!));

      const betaRef = extractHash(betaRow!);
      const followUp = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: betaRef, anchor_to: betaRef, text: "B" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("A\nB\nGAMMA\ndelta\n");
    });
  });
});
