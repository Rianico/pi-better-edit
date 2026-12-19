/**
 * Issue #390 — the model-facing diff body of `edit` and `undo_last_edit` is bounded to 400 lines
 * and 80 KiB with an exact hint, while `details.diff`, structured rows and persisted bytes stay raw.
 * These fixtures pin the boundary arithmetic, the summary/hint/warning order, and the live, dry-run,
 * batch, single-undo, correlated-cut-undo and first-line-over-cap paths end to end.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import {
  MODEL_DIFF_MAX_BYTES,
  MODEL_DIFF_MAX_LINES,
  buildBatchResult,
  capDiffBody,
  finalizeResult,
  finalizeToolResult,
} from "../../src/edit-response.js";
import { initHasher, lineHashes } from "../../src/hashline/hash-identity.js";
import { createLifecycleHooks } from "../../src/lifecycle-hooks/index.js";
import {
  getText,
  setupIntegrationTest,
  useTestHome,
  withTempDir,
  withTempFile,
} from "../support/fixtures.js";

useTestHome();

beforeAll(async () => {
  await initHasher();
});

function numberedRows(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);
}

function fileContent(rows: string[]): string {
  return `${rows.join("\n")}\n`;
}

function showingHint(diff: string): string {
  const truncation = truncateHead(diff, {
    maxLines: MODEL_DIFF_MAX_LINES,
    maxBytes: MODEL_DIFF_MAX_BYTES,
  });
  return `[Diff truncated: showing ${truncation.outputLines}/${truncation.totalLines} lines (${formatSize(truncation.outputBytes)}/${formatSize(truncation.totalBytes)}) — re-read file to see full content]`;
}

function firstLineHint(): string {
  return `[Diff truncated: first line exceeds ${formatSize(MODEL_DIFF_MAX_BYTES)} — use read to inspect file]`;
}

function hookCtx(cwd: string) {
  return {
    cwd,
    ui: { notify() {} },
    sessionManager: { getSessionId: () => "fixture-session" },
  };
}

async function rewriteWholeFile(
  cwd: string,
  file: string,
  path: string,
  beforeRows: string[],
  afterRows: string[],
  dryRun = false,
) {
  const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
  await readTool.execute("r1", { file }, undefined, undefined, ctx);
  const hashes = await lineHashes(fileContent(beforeRows), path);
  const result = await editTool.execute(
    "e1",
    {
      file,
      ...(dryRun ? { dry_run: true } : {}),
      edits: [
        {
          at: "in-place",
          anchor_from: hashes[0]!,
          anchor_to: hashes[beforeRows.length - 1]!,
          text: afterRows.join("\n"),
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  return { ctx, editTool, result };
}

describe("capDiffBody boundaries", () => {
  it("leaves a 3-line diff uncapped with no hint", () => {
    const diff = "+a\n-b\n c";
    expect(capDiffBody(diff)).toEqual({ content: diff, hint: undefined });
  });

  it("leaves exactly 400 lines under the byte cap uncapped with no hint", () => {
    const diff = numberedRows(MODEL_DIFF_MAX_LINES, "+row").join("\n");
    expect(Buffer.byteLength(diff, "utf-8")).toBeLessThanOrEqual(MODEL_DIFF_MAX_BYTES);
    expect(capDiffBody(diff)).toEqual({ content: diff, hint: undefined });
  });

  it("caps a 401-line diff with the exact showing hint", () => {
    const rows = numberedRows(MODEL_DIFF_MAX_LINES + 1, "+row");
    const diff = rows.join("\n");
    const head = rows.slice(0, MODEL_DIFF_MAX_LINES).join("\n");
    const capped = capDiffBody(diff);
    expect(capped.content).toBe(head);
    expect(capped.hint).toBe(
      `[Diff truncated: showing ${MODEL_DIFF_MAX_LINES}/${MODEL_DIFF_MAX_LINES + 1} lines (${formatSize(Buffer.byteLength(head, "utf-8"))}/${formatSize(Buffer.byteLength(diff, "utf-8"))}) — re-read file to see full content]`,
    );
  });

  it("returns empty content and the exact first-line hint when line 1 exceeds the byte cap", () => {
    const diff = `-${"x".repeat(MODEL_DIFF_MAX_BYTES + 1)}`;
    expect(capDiffBody(diff)).toEqual({ content: "", hint: firstLineHint() });
  });
});

describe("finalizeResult and finalizeToolResult cap the model text only", () => {
  const diff = numberedRows(MODEL_DIFF_MAX_LINES + 1, "+row").join("\n");

  it("keeps summary before the capped body and hint before untruncated warnings", () => {
    const capped = capDiffBody(diff);
    const text = finalizeResult({
      diff,
      summary: "Successfully edited 1 file(s)",
      warnings: ["W1", "W2"],
    });
    expect(text).toBe(
      `Successfully edited 1 file(s)\n\n${capped.content}\n\n${capped.hint}\n\nW1\nW2`,
    );
  });

  it("caps a summary-less result and keeps warnings after the hint", () => {
    const capped = capDiffBody(diff);
    expect(finalizeResult({ diff, warnings: ["W1"] })).toBe(
      `${capped.content}\n\n${capped.hint}\n\nW1`,
    );
  });

  it("emits summary, first-line hint and warnings when the capped content is empty", () => {
    const huge = `-${"x".repeat(MODEL_DIFF_MAX_BYTES + 1)}`;
    const text = finalizeResult({
      diff: huge,
      summary: "Successfully edited 1 file(s)",
      warnings: ["W1"],
    });
    expect(text).toBe(`Successfully edited 1 file(s)\n\n${firstLineHint()}\n\nW1`);
    expect(text).not.toContain("\n\n\n");
    expect(finalizeResult({ diff: huge, warnings: ["W1"] })).toBe(`${firstLineHint()}\n\nW1`);
  });

  it("guards on the raw empty diff before composition", () => {
    expect(finalizeResult({ diff: "", summary: "S", warnings: ["W1"] })).toBe("\n\nW1");
    expect(finalizeResult({ diff: "", summary: "S" })).toBe("");
  });

  it("caps finalizeToolResult without mutating details.diff or servedRows", () => {
    const servedRows = [{ position: 0, hash: "AAAA" }];
    const details = { diff, summary: "S", warnings: ["W1"], servedRows };
    const before = JSON.stringify(details);
    const capped = capDiffBody(diff);
    const result = finalizeToolResult(details);
    expect(result.content[0]?.text).toBe(`S\n\n${capped.content}\n\n${capped.hint}\n\nW1`);
    expect(result.servedRows).toBe(servedRows);
    expect(details.diff).toBe(diff);
    expect(JSON.stringify(details)).toBe(before);
  });
});

describe("edit tool model diff cap", () => {
  it("caps a 600-line live rewrite while details and served rows stay raw", async () => {
    const beforeRows = numberedRows(600, "old");
    const afterRows = numberedRows(600, "new");
    await withTempFile("big.txt", fileContent(beforeRows), async ({ cwd, path }) => {
      const { ctx, editTool, result } = await rewriteWholeFile(
        cwd,
        "big.txt",
        path,
        beforeRows,
        afterRows,
      );
      expect(result.isError, getText(result)).toBeFalsy();
      const rawDiff = result.details.diff as string;
      expect(rawDiff.split("\n").length).toBeGreaterThan(MODEL_DIFF_MAX_LINES);
      const text = getText(result);
      const hint = showingHint(rawDiff);
      const capped = capDiffBody(rawDiff);
      expect(text.split("\n")[0]).toContain("Successfully edited 1 file(s)");
      expect(text).toContain(hint);
      expect(text.split("\n").length).toBeLessThanOrEqual(450);
      expect(Buffer.byteLength(capped.content, "utf-8")).toBeLessThanOrEqual(MODEL_DIFF_MAX_BYTES);
      expect(await readFile(path, "utf-8")).toBe(fileContent(afterRows));
      expect(result.details.servedRows?.length).toBe(600);
      expect(result.details.servedByPath?.[0]?.servedRows.length).toBe(600);

      const hooks = createLifecycleHooks();
      const hooked = await hooks.onToolResult(
        {
          toolName: "edit",
          isError: false,
          input: { file: "big.txt" },
          details: result.details,
          content: result.content,
        },
        ctx,
      );
      const hookText = hooked?.content[0]?.text ?? "";
      expect(hookText).toBe(text);

      const addedAnchor = hookText.match(/^\+([A-Za-z0-9]{4})│new 1$/m)?.[1];
      expect(addedAnchor).toBeDefined();
      const followUp = await editTool.execute(
        "e2",
        {
          file: "big.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: addedAnchor!,
              anchor_to: addedAnchor!,
              text: "edited 1",
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(followUp.isError, getText(followUp)).toBeFalsy();
      expect((await readFile(path, "utf-8")).split("\n")[0]).toBe("edited 1");
    });
  });

  it("caps a dry-run rewrite with summary and hint while details stay raw and disk is untouched", async () => {
    const beforeRows = numberedRows(600, "old");
    const afterRows = numberedRows(600, "new");
    await withTempFile("dry.txt", fileContent(beforeRows), async ({ cwd, path }) => {
      const { result } = await rewriteWholeFile(cwd, "dry.txt", path, beforeRows, afterRows, true);
      expect(result.isError, getText(result)).toBeFalsy();
      const rawDiff = result.details.diff as string;
      expect(rawDiff.split("\n").length).toBeGreaterThan(MODEL_DIFF_MAX_LINES);
      const text = getText(result);
      expect(text.split("\n")[0]).toContain("[DRY RUN] Validated 1 file(s)");
      expect(text).toContain(showingHint(rawDiff));
      expect(result.details.dryRun).toBe(true);
      expect(result.details.servedRows).toEqual([]);
      expect(await readFile(path, "utf-8")).toBe(fileContent(beforeRows));
    });
  });

  it("replaces a 90KB single line end-to-end with the exact first-line hint", async () => {
    const hugeRow = `legacy ${"x".repeat(90 * 1024)}`;
    const before = "short\n";
    await withTempFile("huge.txt", before, async ({ cwd, path }) => {
      const { ctx, readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "huge.txt" }, undefined, undefined, ctx);
      const hashes = await lineHashes(before, path);
      const edited = await editTool.execute(
        "e1",
        {
          file: "huge.txt",
          edits: [
            { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: hugeRow },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(edited.isError, getText(edited)).toBeFalsy();
      expect(getText(edited).split("\n")[0]).toContain("Successfully edited 1 file(s)");
      expect(edited.details.diff).toContain(hugeRow);
      expect(await readFile(path, "utf-8")).toBe(`${hugeRow}\n`);

      const undone = await undoTool.execute("u1", { path: "huge.txt" }, undefined, undefined, ctx);
      expect(undone.isError, getText(undone)).toBeFalsy();
      const rawDiff = undone.details!.diff;
      expect(rawDiff.split("\n")[0]!.length).toBeGreaterThan(MODEL_DIFF_MAX_BYTES);
      const finalText = finalizeToolResult(undone.details!).content[0]?.text ?? "";
      expect(finalText).toBe(firstLineHint());
      expect(finalText).not.toContain("\n\n\n");
      expect(getText(undone)).toContain("Undone last edit on huge.txt.");
      expect(await readFile(path, "utf-8")).toBe(before);
      const hooks = createLifecycleHooks();
      const hooked = await hooks.onToolResult(
        {
          toolName: "undo_last_edit",
          isError: false,
          input: { path: "huge.txt" },
          details: undone.details,
        },
        ctx,
      );
      expect(hooked?.content[0]?.text).toBe(finalText);
    });
  });

  it("caps buildBatchResult directly while details.diff, servedRows and servedByPath stay raw", () => {
    const rendered = numberedRows(600, "+row").join("\n");
    const result = buildBatchResult([
      {
        path: "a.ts",
        result: "new\n",
        resultHashes: ["AAAA"],
        resultHash: "snap-a",
        warnings: ["W1"],
        driftNotice: undefined,
        appliedCount: 1,
        noopCount: 0,
        totalAddedLines: 1,
        totalRemovedLines: 1,
        renderedDiff: { diff: rendered, firstChangedLine: 1, lastChangedLine: 2 },
      },
    ]);
    const rawDiff = `--- a.ts ---\n${rendered}`;
    expect(result.details.diff).toBe(rawDiff);
    const text = result.content[0]!.text;
    const hint = showingHint(rawDiff);
    expect(text.split("\n")[0]).toContain("Successfully edited 1 file(s)");
    expect(text).toContain(hint);
    expect(text.indexOf(hint)).toBeLessThan(text.indexOf("W1"));
    expect(text.split("\n").length).toBeLessThanOrEqual(450);
    expect(result.details.servedRows).toHaveLength(1);
    expect(result.details.servedByPath?.[0]?.servedRows).toHaveLength(1);
    const finalized = finalizeToolResult(result.details);
    expect(finalized.content[0]?.text).toBe(text);
    expect(result.details.diff).toBe(rawDiff);
    expect((text.match(/\[Diff truncated:/g) ?? []).length).toBe(1);
  });
});

describe("undo_last_edit model diff cap", () => {
  it("caps a 600-line single-file undo through finalizeToolResult and the lifecycle hook", async () => {
    const beforeRows = numberedRows(600, "old");
    const afterRows = numberedRows(600, "new");
    await withTempFile("big.txt", fileContent(beforeRows), async ({ cwd, path }) => {
      const { ctx, result: editResult } = await rewriteWholeFile(
        cwd,
        "big.txt",
        path,
        beforeRows,
        afterRows,
      );
      expect(editResult.isError, getText(editResult)).toBeFalsy();
      const { undoTool } = setupIntegrationTest(cwd);
      const undoResult = await undoTool.execute(
        "u1",
        { path: "big.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(undoResult.isError, getText(undoResult)).toBeFalsy();
      const rawDiff = undoResult.details!.diff;
      expect(rawDiff.split("\n").length).toBeGreaterThan(MODEL_DIFF_MAX_LINES);
      const beforeFinalize = JSON.stringify(undoResult.details);
      const expectedHint = showingHint(rawDiff);
      const finalized = finalizeToolResult(undoResult.details!);
      const finalText = finalized.content[0]?.text ?? "";
      expect(finalText).toContain(expectedHint);
      expect(finalText.split("\n").length).toBeLessThanOrEqual(450);
      expect(JSON.stringify(undoResult.details)).toBe(beforeFinalize);
      expect(undoResult.details!.servedRows?.length).toBe(600);
      expect(await readFile(path, "utf-8")).toBe(fileContent(beforeRows));

      const hooks = createLifecycleHooks();
      const hooked = await hooks.onToolResult(
        {
          toolName: "undo_last_edit",
          isError: false,
          input: { path: "big.txt" },
          details: undoResult.details,
        },
        ctx,
      );
      expect(hooked?.content[0]?.text).toBe(finalText);
    });
  });

  it("leaves a 3-line undo uncapped with its restored anchors", async () => {
    const content = "a\nb\nc\n";
    await withTempFile("small.txt", content, async ({ cwd, path }) => {
      const { ctx, readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "small.txt" }, undefined, undefined, ctx);
      const hashes = await lineHashes(content, path);
      const editResult = await editTool.execute(
        "e1",
        {
          file: "small.txt",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "B" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(editResult.isError, getText(editResult)).toBeFalsy();
      const undoResult = await undoTool.execute(
        "u1",
        { path: "small.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(undoResult.isError, getText(undoResult)).toBeFalsy();
      expect(undoResult.details!.diff.split("\n").length).toBeLessThanOrEqual(MODEL_DIFF_MAX_LINES);
      const hooks = createLifecycleHooks();
      const hooked = await hooks.onToolResult(
        {
          toolName: "undo_last_edit",
          isError: false,
          input: { path: "small.txt" },
          details: undoResult.details,
        },
        ctx,
      );
      const text = hooked?.content[0]?.text ?? "";
      expect(text).not.toContain("[Diff truncated:");
      expect(text).toContain(`${hashes[1]}│b`);
      expect(await readFile(path, "utf-8")).toBe(content);
    });
  });

  it("caps a large correlated-cut undo and restores both files byte-exact", async () => {
    await withTempDir("cut-diff-cap-", async (cwd) => {
      const sourceRows = numberedRows(600, "src");
      const targetRows = numberedRows(3, "tgt");
      const sourceBefore = fileContent(sourceRows);
      const targetBefore = fileContent(targetRows);
      await writeFile(join(cwd, "source.txt"), sourceBefore, "utf-8");
      await writeFile(join(cwd, "target.txt"), targetBefore, "utf-8");
      const { ctx, readTool, editTool, undoTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "source.txt" }, undefined, undefined, ctx);
      await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, ctx);
      const sourcePath = join(cwd, "source.txt");
      const targetPath = join(cwd, "target.txt");
      const hs = await lineHashes(sourceBefore, sourcePath);
      const ht = await lineHashes(targetBefore, targetPath);
      const editResult = await editTool.execute(
        "e1",
        {
          file: "target.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: ht[0]!,
              anchor_to: ht[0]!,
              text_ref: {
                anchor_from: hs[0]!,
                anchor_to: hs[449]!,
                file: "source.txt",
                mode: "cut",
              },
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(editResult.isError, getText(editResult)).toBeFalsy();
      const undoResult = await undoTool.execute(
        "u1",
        { path: "target.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(undoResult.isError, getText(undoResult)).toBeFalsy();
      const rawDiff = undoResult.details!.diff;
      expect(rawDiff.split("\n").length).toBeGreaterThan(MODEL_DIFF_MAX_LINES);
      const expectedHint = showingHint(rawDiff);
      const beforeFinalize = JSON.stringify(undoResult.details);
      const finalized = finalizeToolResult(undoResult.details!);
      const finalText = finalized.content[0]?.text ?? "";
      expect(finalText).toContain(expectedHint);
      expect(finalText.split("\n").length).toBeLessThanOrEqual(450);
      expect(JSON.stringify(undoResult.details)).toBe(beforeFinalize);
      expect(undoResult.details!.servedRows?.length).toBe(603);
      expect(await readFile(sourcePath, "utf-8")).toBe(sourceBefore);
      expect(await readFile(targetPath, "utf-8")).toBe(targetBefore);

      const hooks = createLifecycleHooks();
      const hooked = await hooks.onToolResult(
        {
          toolName: "undo_last_edit",
          isError: false,
          input: { path: "target.txt" },
          details: undoResult.details,
        },
        hookCtx(cwd),
      );
      expect(hooked?.content[0]?.text).toBe(finalText);
    });
  });
});
