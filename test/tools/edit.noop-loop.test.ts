import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "fs/promises";
import { join } from "path";
import { compPreview } from "../../src/edit";
import { withTempFile, setupIntegrationTest, getText, extractHash } from "../support/fixtures";

const NOOP_LINE_1 = "bbb";

async function readSample(ctx: any, readTool: any): Promise<string[]> {
  const r1 = await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
  return getText(r1)
    .split("\n")
    .filter((line) => line.includes("│"))
    .map((line) => extractHash(line));
}

describe("edit tool noop-loop guard", () => {
  it("rejects the third identical noop with [E_NOOP_LOOP] and serves the current range", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await readSample(ctx, readTool);
      const payload = {
        file: "sample.ts",
        edits: [
          { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
        ],
      };

      const first = await editTool.execute("e1", payload, undefined, undefined, ctx);
      expect(first.details.classification).toBe("noop");
      expect(getText(first)).toContain("No changes made");
      expect(getText(first)).not.toContain("[E_NOOP_LOOP]");

      const second = await editTool.execute("e2", payload, undefined, undefined, ctx);
      expect(second.details.classification).toBe("noop");
      expect(getText(second)).toContain("No changes made");
      expect(getText(second)).toContain("[USER] [W_NOOP]");
      expect(getText(second)).toContain("did not change the range");

      const err = (await editTool
        .execute("e3", payload, undefined, undefined, ctx)
        .catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain("[MODEL]");
      expect(err.message).toContain("[E_NOOP_LOOP]");
      expect(err.message).toContain("submitted 3 times");
      expect(err.message).toContain(`│${NOOP_LINE_1}`);
    });
  });

  it("resets the counter when a real applied edit lands on the same file", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await readSample(ctx, readTool);
      const noopPayload = {
        file: "sample.ts",
        edits: [
          { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
        ],
      };

      await editTool.execute("e1", noopPayload, undefined, undefined, ctx);

      await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const again = await editTool.execute("e3", noopPayload, undefined, undefined, ctx);
      expect(again.details.classification).toBe("noop");
      expect(getText(again)).toContain("No changes made");
      expect(getText(again)).not.toContain("[E_NOOP_LOOP]");
    });
  });

  it("resets the counter when a noop uses a different payload", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await readSample(ctx, readTool);

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "ccc" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const third = await editTool.execute(
        "e3",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(third.details.classification).toBe("noop");
      expect(getText(third)).not.toContain("[E_NOOP_LOOP]");
      expect(getText(third)).not.toContain("no-op'd twice");
    });
  });

  it("keeps counters per file so a loop in one file does not affect another", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      await writeFile(join(cwd, "other.ts"), "aaa\nbbb\nccc\n", "utf-8");

      const hashes = await readSample(ctx, readTool);
      const rOther = await readTool.execute("r1", { file: "other.ts" }, undefined, undefined, ctx);
      const otherHashes = getText(rOther)
        .split("\n")
        .filter((line) => line.includes("│"))
        .map((line) => extractHash(line));
      const payloadA = {
        file: "sample.ts",
        edits: [
          { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
        ],
      };
      await editTool.execute("a1", payloadA, undefined, undefined, ctx);
      await editTool.execute("a2", payloadA, undefined, undefined, ctx);

      const other = await editTool.execute(
        "b1",
        {
          file: "other.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: otherHashes[1]!,
              anchor_to: otherHashes[1]!,
              text: NOOP_LINE_1,
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(other.details.classification).toBe("noop");
      expect(getText(other)).not.toContain("[E_NOOP_LOOP]");

      const err = (await editTool
        .execute("a3", payloadA, undefined, undefined, ctx)
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_NOOP_LOOP]");
    });
  });

  it("treats a legacy-tuple resend as identical to the object form", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await readSample(ctx, readTool);

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const legacyResend = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(legacyResend.details.classification).toBe("noop");
      expect(getText(legacyResend)).toContain("[USER] [W_NOOP]");
      expect(getText(legacyResend)).toContain("did not change the range");

      const err = (await editTool
        .execute(
          "e3",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_NOOP_LOOP]");
      expect(err.message).toContain("submitted 3 times");
    });
  });

  it("serves rows usable as anchors for a follow-up applied edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await readSample(ctx, readTool);
      const payload = {
        file: "sample.ts",
        edits: [
          { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
        ],
      };

      await editTool.execute("e1", payload, undefined, undefined, ctx);
      await editTool.execute("e2", payload, undefined, undefined, ctx);
      const err = (await editTool
        .execute("e3", payload, undefined, undefined, ctx)
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_NOOP_LOOP]");

      const servedRow = err.message.split("\n").find((l) => l.includes(`│${NOOP_LINE_1}`))!;
      const servedHash = extractHash(servedRow);

      const followUp = await editTool.execute(
        "e4",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: servedHash, anchor_to: servedHash, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
    });
  });

  it("never lets previews (noPersist) trip the guard", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await readSample(ctx, readTool);

      for (let i = 0; i < 5; i++) {
        const preview = await compPreview(
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
            ],
          },
          cwd,
          ctx,
        );
        expect("error" in preview ? preview.error : "no error").toContain("No changes made");
      }

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: NOOP_LINE_1 },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.details.classification).toBe("noop");
      expect(getText(result)).not.toContain("[E_NOOP_LOOP]");
    });
  });
});
