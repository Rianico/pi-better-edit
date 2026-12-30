import { beforeAll, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execute, isMutationSuccess } from "../../src/mutation-engine/index.js";
import { normReq, assertReq, type NormalizedEditRequest } from "../../src/payload-contract.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import {
  clearSession,
  findForeignServedSpan,
  recordAnchorLine,
} from "../../src/served-session/anchor-line-map.js";
import {
  anchorRows,
  extractHash,
  getText,
  setupIntegrationTest,
  TEST_SESSION_ID,
  useTestHome,
  withTempDir,
} from "../support/fixtures.js";

useTestHome();

beforeAll(async () => {
  await initHasher();
});

function admit(raw: unknown): NormalizedEditRequest {
  const canonical = normReq(raw);
  assertReq(canonical);
  return canonical as NormalizedEditRequest;
}

function warningLines(details: { warnings?: string[] }, token: string): string[] {
  return (details.warnings ?? []).filter((warning) => warning.includes(token));
}

describe("structural guideline hints (applied warnings)", () => {
  it('names at: "after" when an in-place single-line edit repeats the anchor line first', async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempDir("at-hint-after-", async (cwd) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await writeFile(join(cwd, "sample.txt"), content, "utf-8");
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, ctx);
      const h = await lineHashes(content, join(cwd, "sample.txt"));
      const result = await execute(
        admit({
          file: "sample.txt",
          edits: [
            { at: "in-place", anchor_from: h[1]!, anchor_to: h[1]!, text: "beta\ninserted line" },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      expect(await readFile(join(cwd, "sample.txt"), "utf-8")).toBe(
        "alpha\nbeta\ninserted line\ngamma\n",
      );
      const hints = warningLines(result.toolResult.details, "[W_INSERT_PLACEMENT_HINT]");
      expect(hints).toHaveLength(1);
      expect(hints[0]).toContain("[MODEL] [W_INSERT_PLACEMENT_HINT]");
      expect(hints[0]).toContain('use "at": "after" with only the 1 new line.');
      expect(getText(result.toolResult)).toContain("[W_INSERT_PLACEMENT_HINT]");
    });
  });

  it('names at: "before" when the anchor line repeats last', async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempDir("at-hint-before-", async (cwd) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await writeFile(join(cwd, "sample.txt"), content, "utf-8");
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, ctx);
      const h = await lineHashes(content, join(cwd, "sample.txt"));
      const result = await execute(
        admit({
          file: "sample.txt",
          edits: [
            { at: "in-place", anchor_from: h[1]!, anchor_to: h[1]!, text: "inserted line\nbeta" },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      const hints = warningLines(result.toolResult.details, "[W_INSERT_PLACEMENT_HINT]");
      expect(hints).toHaveLength(1);
      expect(hints[0]).toContain('use "at": "before" with only the 1 new line.');
    });
  });

  it("stays silent for a normal replacement and for explicit at placement", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempDir("at-hint-silent-", async (cwd) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await writeFile(join(cwd, "sample.txt"), content, "utf-8");
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, ctx);
      const h = await lineHashes(content, join(cwd, "sample.txt"));
      const replace = await execute(
        admit({
          file: "sample.txt",
          edits: [{ at: "in-place", anchor_from: h[1]!, anchor_to: h[1]!, text: "BETA" }],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(replace)).toBe(true);
      if (!isMutationSuccess(replace)) return;
      expect(warningLines(replace.toolResult.details, "[W_INSERT_PLACEMENT_HINT]")).toEqual([]);
      const insert = await execute(
        admit({
          file: "sample.txt",
          edits: [{ anchor_from: h[0]!, anchor_to: h[0]!, text: "inserted", at: "after" }],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(insert)).toBe(true);
      if (!isMutationSuccess(insert)) return;
      expect(warningLines(insert.toolResult.details, "[W_INSERT_PLACEMENT_HINT]")).toEqual([]);
    });
  });

  it("names text_ref with source file and anchors when literal text repeats a foreign served span", async () => {
    const sourceContent = "export function moved() {\n  return 42;\n}\n";
    const targetContent = "alpha\nmarker\nomega\n";
    await withTempDir("text-ref-hint-", async (cwd) => {
      await writeFile(join(cwd, "source.txt"), sourceContent, "utf-8");
      await writeFile(join(cwd, "target.txt"), targetContent, "utf-8");
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const sourceRead = await readTool.execute(
        "r1",
        { file: "source.txt" },
        undefined,
        undefined,
        ctx,
      );
      await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, ctx);
      const sourceAnchors = anchorRows(getText(sourceRead)).map(extractHash);
      expect(sourceAnchors).toHaveLength(3);
      const h = await lineHashes(targetContent, join(cwd, "target.txt"));
      const result = await execute(
        admit({
          file: "target.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: h[1]!,
              anchor_to: h[1]!,
              text: "export function moved() {\r\n  return 42;\r\n}",
            },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      const hints = warningLines(result.toolResult.details, "[W_TEXT_REF_HINT]");
      expect(hints).toHaveLength(1);
      expect(hints[0]).toContain(
        "[MODEL] [W_TEXT_REF_HINT] Replacement text repeats 3 served lines",
      );
      expect(hints[0]).toContain("source.txt");
      expect(hints[0]).toContain(
        `"text_ref": { "file": "source.txt", "anchor_from": "${sourceAnchors[0]}", "anchor_to": "${sourceAnchors[2]}", "mode": "copy" }`,
      );
      expect(getText(result.toolResult)).toContain("[W_TEXT_REF_HINT]");
    });
  });

  it("stays silent when the foreign span arrives through text_ref", async () => {
    const sourceContent = "export function moved() {\n  return 42;\n}\n";
    const targetContent = "alpha\nmarker\nomega\n";
    await withTempDir("text-ref-hint-silent-", async (cwd) => {
      await writeFile(join(cwd, "source.txt"), sourceContent, "utf-8");
      await writeFile(join(cwd, "target.txt"), targetContent, "utf-8");
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const sourceRead = await readTool.execute(
        "r1",
        { file: "source.txt" },
        undefined,
        undefined,
        ctx,
      );
      await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, ctx);
      const sourceAnchors = anchorRows(getText(sourceRead)).map(extractHash);
      const h = await lineHashes(targetContent, join(cwd, "target.txt"));
      const result = await execute(
        admit({
          file: "target.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: h[1]!,
              anchor_to: h[1]!,
              text_ref: {
                file: "source.txt",
                anchor_from: sourceAnchors[0]!,
                anchor_to: sourceAnchors[2]!,
                mode: "copy",
              },
            },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      expect(warningLines(result.toolResult.details, "[W_TEXT_REF_HINT]")).toEqual([]);
    });
  });

  it("suppresses placement hints in dry-run plans", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempDir("at-hint-dry-run-", async (cwd) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await writeFile(join(cwd, "sample.txt"), content, "utf-8");
      await readTool.execute("r1", { file: "sample.txt" }, undefined, undefined, ctx);
      const h = await lineHashes(content, join(cwd, "sample.txt"));
      const result = await execute(
        admit({
          file: "sample.txt",
          dry_run: true,
          edits: [
            { at: "in-place", anchor_from: h[1]!, anchor_to: h[1]!, text: "beta\ninserted line" },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      expect(warningLines(result.toolResult.details, "[W_INSERT_PLACEMENT_HINT]")).toEqual([]);
    });
  });

  it("does not emit placement hints for materialized foreign text_ref items", async () => {
    const sourceContent = "}\nconst copied = 1;\n";
    const targetContent = "}\nmarker\n";
    await withTempDir("foreign-ref-no-placement-hint-", async (cwd) => {
      await writeFile(join(cwd, "source.txt"), sourceContent, "utf-8");
      await writeFile(join(cwd, "target.txt"), targetContent, "utf-8");
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const sourceRead = await readTool.execute(
        "r1",
        { file: "source.txt" },
        undefined,
        undefined,
        ctx,
      );
      await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, ctx);
      const sourceAnchors = anchorRows(getText(sourceRead)).map(extractHash);
      const h = await lineHashes(targetContent, join(cwd, "target.txt"));
      const result = await execute(
        admit({
          file: "target.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: h[0]!,
              anchor_to: h[0]!,
              text_ref: {
                file: "source.txt",
                anchor_from: sourceAnchors[0]!,
                anchor_to: sourceAnchors[1]!,
                mode: "copy",
              },
            },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      expect(warningLines(result.toolResult.details, "[W_INSERT_PLACEMENT_HINT]")).toEqual([]);
    });
  });
});

describe("foreign served span matcher", () => {
  it("counts non-whitespace chars and matches only the latest snapshot", () => {
    const key = "foreign-span-hint-unit";
    const source = "/virtual/source.txt";
    const target = "/virtual/target.txt";
    clearSession(key);
    // Ref: docs/spec/search-and-read-evolution.md — #454 slice seam: each anchor records its own served line text.
    recordAnchorLine(key, source, "aA1x", 1, "snap-1", "          }");
    recordAnchorLine(key, source, "bB2y", 2, "snap-1", "          }");
    expect(findForeignServedSpan(key, target, ["          }", "          }"])).toBeUndefined();
    clearSession(key);
    recordAnchorLine(key, source, "cC3z", 1, "snap-1", "export function moved() {");
    recordAnchorLine(key, source, "dD4w", 2, "snap-1", "  return 42;");
    recordAnchorLine(key, source, "eE5v", 3, "snap-1", "}");
    expect(
      findForeignServedSpan(key, target, ["export function moved() {", "  return 42;"]),
    ).toEqual({ path: source, anchorFrom: "cC3z", anchorTo: "dD4w", lineCount: 2 });
    recordAnchorLine(key, source, "fF6u", 1, "snap-2");
    expect(
      findForeignServedSpan(key, target, ["export function moved() {", "  return 42;"]),
    ).toBeUndefined();
    clearSession(key);
  });
});
