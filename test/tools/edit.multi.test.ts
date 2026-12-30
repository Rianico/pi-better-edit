import { describe, expect, it } from "vitest";
import { Compile } from "typebox/compile";
import { readFile, writeFile } from "fs/promises";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { editToolSchema } from "../../src/edit";
import { prepareEditArguments } from "../../src/edit-normalize";
import { withTempFile, setupIntegrationTest, getText, extractHash } from "../support/fixtures";

/** The unified batch-rejection verdict line every multi-item rejection carries (spec #329 §4). */
const BATCH_VERDICT =
  /^\[MODEL\] Batch rejected: \d+ of \d+ edits? failed; nothing was written\.$/m;

async function doRead(ctx: any, readTool: any, path: string) {
  await readTool.execute("r1", { file: path }, undefined, undefined, ctx);
}

describe("edit multi-item tool", () => {
  it("applies disjoint same-file ranges in order", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\neee\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\nddd\neee\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
            { at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "CCC" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited 1 file(s)");
      expect(getText(result)).toContain("2 of 2 edit(s) applied");
      expect(await readFile(path, "utf-8")).toBe("AAA\nbbb\nCCC\nddd\neee\n");
      expect(result.details.diff).toContain("│AAA");
      expect(result.details.diff).toContain("│CCC");
    });
  });

  it("matches single-edit behavior for a one-item payload", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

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
      expect(getText(result)).toContain("Successfully edited 1 file(s)");
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
      expect(result.details.diff).toContain("│BBB");
    });
  });

  it("rejects the whole call with nothing written when one item has a stale anchor", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", path);
      await doRead(ctx, readTool, "sample.ts");

      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "two" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("- edit[1] (sample.ts) [E_TARGET_LOST]:");
      expect(rejection.message).not.toContain("[E_BATCH_ABORT]");
      expect(rejection.message).toMatch(BATCH_VERDICT);

      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\n");
    });
  });

  it("serves a fresh read when an item's boundary anchor went stale", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", path);
      await doRead(ctx, readTool, "sample.ts");

      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const err = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
              {
                at: "in-place",
                anchor_from: hashes[1]!,
                anchor_to: hashes[2]!,
                text: "BETA\ngamma",
              },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_UNVERIFIED_RANGE]");
      expect(err.message).toContain("- edit[1] (sample.ts) [E_UNVERIFIED_RANGE]:");
      expect(err.message).not.toContain("[E_BATCH_ABORT]");
      expect(err.message).toMatch(BATCH_VERDICT);
      expect(err.message).toContain("Current range (fresh read):");

      const servedBeta = err.message.split("\n").find((l) => /^\s*[A-Za-z0-9]{4}│BETA$/.test(l));
      expect(servedBeta).toBeDefined();
      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\n");

      const servedHash = extractHash(servedBeta!);
      const followUp = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: servedHash, anchor_to: servedHash, text: "beta" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("alpha\nbeta\ngamma\n");
    });
  });

  it("rejects overlapping items with nothing written", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "XX" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;
      expect(rejection.message).toMatch(
        /\[MODEL\] Batch rejected: 1 of 2 edits failed; nothing was written\./,
      );
      expect(rejection.message).toContain(
        "- edit[1] (sample.ts) [E_BATCH_ABORT]: its span (lines 2-2) overlaps edit[0] (lines 2-2) at lines 2-2.",
      );

      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("reports a noop item without failing the call", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
            { at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "ccc" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("1 of 2 edit(s) applied (1 noop)");
      expect(getText(result)).not.toContain("was a noop");
      expect(result.details.warnings ?? []).toHaveLength(0);
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
      expect(result.details.metrics.classification).toBe("applied");
    });
  });

  it("reports no changes for an all-noop call", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "bbb" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("No changes made");
      expect(result.details.metrics.classification).toBe("noop");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("rejects malformed envelopes with [E_BAD_PAYLOAD] without touching files", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const validator = Compile(editToolSchema);
      expect(
        validator.Check({
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[0]!,
              anchor_to: hashes[0]!,
              at: "in-place",
              text: "AAA",
            },
          ],
        }),
      ).toBe(true);
      expect(
        validator.Check({
          file: "sample.ts",
          edits: [
            {
              at: "in-place",
              file: "sample.ts",
              anchor_from: hashes[0]!,
              anchor_to: hashes[0]!,
              text: "AAA",
            },
          ],
        }),
      ).toBe(false);

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              {
                at: "in-place",
                file: "sample.ts",
                anchor_from: hashes[0]!,
                anchor_to: hashes[0]!,
                text: "AAA",
              },
            ],
          } as any,
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);
      await expect(
        editTool.execute("e1", { file: "sample.ts", edits: [] }, undefined, undefined, ctx),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);

      await expect(editTool.execute("e1", "nope", undefined, undefined, ctx)).rejects.toThrow(
        /E_BAD_PAYLOAD/,
      );

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [[hashes[0]!, hashes[0]!]],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);

      const validItem = [hashes[0]!, hashes[0]!, "AAA"];
      const tooMany = Array.from({ length: 33 }, () => validItem);
      await expect(
        editTool.execute("e1", { file: "sample.ts", edits: tooMany }, undefined, undefined, ctx),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);

      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("edits with an explicit file and carries no inference warning", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");
      expect(
        result.details.warnings?.some((w: string) => w.includes('missing "file" resolved to')) ??
          false,
      ).toBe(false);
      expect(await readFile(path, "utf-8")).toBe("AAA\nbbb\n");
    });
  });

  it("applies item autocorrections (reversed range swap) like single edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[0]!, text: "XX" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");
      expect(result.details.warnings?.some((w: string) => w.includes("[W_REVERSED_ANCHORS]"))).toBe(
        true,
      );
      expect(await readFile(path, "utf-8")).toBe("XX\n");
    });
  });

  it("reports drift outside the edited range on a successful call", async () => {
    await withTempFile(
      "sample.ts",
      "alpha\nbeta\ngamma\ndelta\nepsilon\n",
      async ({ cwd, path }) => {
        const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
        const hashes = await lineHashes("alpha\nbeta\ngamma\ndelta\nepsilon\n", path);
        await doRead(ctx, readTool, "sample.ts");

        await writeFile(path, "alpha\nbeta\ngamma\ndelta\nEPSILON\n", "utf-8");

        const result = await editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BETA" },
            ],
          },
          undefined,
          undefined,
          ctx,
        );
        expect(getText(result)).toContain("Successfully edited");
        expect(result.details.driftNotice).toContain("drift:");
        expect(result.details.driftNotice).toContain("EPSILON");
        expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\ndelta\nEPSILON\n");
      },
    );
  });

  it("applies the noop-loop guard to repeated all-noop calls", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const payload = {
        file: "sample.ts",
        edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "bbb" }],
      };

      const first = await editTool.execute("e1", payload, undefined, undefined, ctx);
      expect(first.details.metrics.classification).toBe("noop");
      expect(getText(first)).not.toContain("[E_NOOP_LOOP]");

      const second = await editTool.execute("e2", payload, undefined, undefined, ctx);
      expect(getText(second)).toContain("[W_NOOP]");

      await expect(editTool.execute("e3", payload, undefined, undefined, ctx)).rejects.toThrow(
        /\[E_NOOP_LOOP\]/,
      );
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("serves the failing item's current range as usable anchors after a rejection", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const err = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "XX" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_BATCH_ABORT]");

      const servedRow = err.message.split("\n").find((l) => l.includes(`│${"bbb"}`))!;
      const servedHash = extractHash(servedRow);

      const followUp = await editTool.execute(
        "e2",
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
});
describe("edit multi-item batch error aggregation", () => {
  it("reports every failing span together instead of failing fast on the first", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\neee\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\nddd\neee\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
              { at: "in-place", anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "xx" },
              { at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "CCC" },
              { at: "in-place", anchor_from: "QQQQ", anchor_to: "QQQQ", text: "yy" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("- edit[1] (sample.ts) [E_UNKNOWN_ANCHOR]:");
      expect(rejection.message).toContain("- edit[3] (sample.ts) [E_UNKNOWN_ANCHOR]:");
      expect(rejection.message).toContain("[E_UNKNOWN_ANCHOR]");
      expect(rejection.message).not.toContain("- edit[0] (sample.ts)");
      expect(rejection.message).not.toContain("- edit[2] (sample.ts)");
      expect(rejection.message).toMatch(BATCH_VERDICT);
      expect((rejection as { code?: unknown }).code).toBe("E_UNKNOWN_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\nddd\neee\n");
    });
  });

  it("keeps the single-failure envelope unchanged when only one item fails", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
              { at: "in-place", anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "xx" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("- edit[1] (sample.ts) [E_UNKNOWN_ANCHOR]:");
      expect(rejection.message).toMatch(BATCH_VERDICT);
      expect((rejection.message.match(/\(sample\.ts\) \[E_UNKNOWN_ANCHOR\]/g) ?? []).length).toBe(
        1,
      );
      expect(rejection.message).not.toContain("; edit[");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("aggregates multiple malformed anchors with each code inline", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
              { at: "in-place", anchor_from: "!!", anchor_to: "!!", text: "xx" },
              { at: "in-place", anchor_from: "##", anchor_to: "##", text: "yy" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("- edit[1] (sample.ts) [E_MALFORMED_ANCHOR]:");
      expect(rejection.message).toContain("- edit[2] (sample.ts) [E_MALFORMED_ANCHOR]:");
      expect((rejection.message.match(/\[E_MALFORMED_ANCHOR\]/g) ?? []).length).toBe(2);
      expect(rejection.message).toMatch(BATCH_VERDICT);
      expect((rejection as { code?: unknown }).code).toBe("E_MALFORMED_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("pins mixed error codes: first item's domain code, suppressed details, unioned serve rows", async () => {
    await withTempFile(
      "sample.ts",
      "alpha\nbeta\ngamma\ndelta\nepsilon\n",
      async ({ cwd, path }) => {
        const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
        const hashes = await lineHashes("alpha\nbeta\ngamma\ndelta\nepsilon\n", path);
        await doRead(ctx, readTool, "sample.ts");

        await writeFile(path, "alpha\nBETA\ngamma\ndelta\nepsilon\n", "utf-8");

        const rejection = (await editTool
          .execute(
            "e1",
            {
              file: "sample.ts",
              edits: [
                { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
                {
                  at: "in-place",
                  anchor_from: hashes[1]!,
                  anchor_to: hashes[2]!,
                  text: "BETA\ngamma",
                },
                { at: "in-place", anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "xx" },
              ],
            },
            undefined,
            undefined,
            ctx,
          )
          .catch((error: unknown) => error)) as Error & {
          code?: unknown;
          details?: unknown;
          servedRows?: { position: number; hash: string }[];
          servedBlock?: unknown;
        };

        expect(rejection.message).toContain("- edit[1] (sample.ts) [E_UNVERIFIED_RANGE]:");
        expect(rejection.message).toContain("- edit[2] (sample.ts) [E_UNKNOWN_ANCHOR]:");
        expect(rejection.message).toMatch(BATCH_VERDICT);
        expect(rejection.code).toBe("E_UNVERIFIED_RANGE");
        expect(rejection.message).toContain("[E_UNVERIFIED_RANGE]");
        expect(rejection.message).toContain("[E_UNKNOWN_ANCHOR]");
        expect(rejection.details).toBeUndefined();
        expect(Array.isArray(rejection.servedRows) && rejection.servedRows.length > 0).toBe(true);
        expect(typeof rejection.servedBlock === "string" && rejection.servedBlock.length > 0).toBe(
          true,
        );
        expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\ndelta\nepsilon\n");
      },
    );
  });

  it("names both conflicting ranges when spans overlap", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[1]!, text: "X" },
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "Y" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toMatch(BATCH_VERDICT);
      expect(rejection.message).toContain("[E_BATCH_ABORT]");
      expect(rejection.message).toContain(
        "- edit[1] (sample.ts) [E_BATCH_ABORT]: its span (lines 2-3) overlaps edit[0] (lines 1-2) at lines 2-2.",
      );
      expect(rejection.message).toContain("edit[0]");
      expect(rejection.message).toContain("edit[1]");
      expect(rejection.message).toContain("lines 1-2");
      expect(rejection.message).toContain("lines 2-3");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });
});
describe("prepareEditArguments normalization", () => {
  it("keeps the canonical object-root payload unchanged", () => {
    const args = {
      file: "a.ts",
      edits: [{ at: "in-place", anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
    };
    expect(prepareEditArguments(args)).toEqual(args);
  });

  it("rejects a null file fail-closed", () => {
    expect(() =>
      prepareEditArguments({
        file: null,
        edits: [
          { at: "in-place", anchor_from: "AAA", anchor_to: "BBB", text: "x" },
          { at: "in-place", anchor_from: "CCC", anchor_to: "DDD", text: "" },
        ],
      }),
    ).toThrow(/\[E_BAD_PAYLOAD\]/);
  });

  it("rejects malformed shapes with an actionable E_BAD_PAYLOAD hint", () => {
    for (const args of [
      undefined,
      {},
      "a.ts",
      { file: "a.ts" },
      { file: "a.ts", edits: [] },
      { file: "a.ts", edits: "nope" },
      { file: "a.ts", edits: [["AAA"]] },
      { edit: ["a.ts", ["AAA", "BBB"], "x"] },
      ["a.ts", ["AAA", "BBB"], "x"],
    ]) {
      expect(() => prepareEditArguments(args)).toThrow(/\[E_BAD_PAYLOAD\]/);
      expect(() => prepareEditArguments(args)).toThrow(
        /Edit payload:|it is exactly \{ file|an item is exactly/,
      );
    }
  });
});
