/**
 * Issue #390 — the model-facing diff body of `edit` and `undo_last_edit` is bounded to 400 lines
 * and 80 KiB with an exact hint, while `details.diff`, structured rows and persisted bytes stay raw.
 * These fixtures pin the boundary arithmetic, the summary/hint/warning order, and the live, dry-run,
 * batch, single-undo, correlated-cut-undo and first-line-over-cap paths end to end.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MODEL_DIFF_MAX_BYTES,
  MODEL_DIFF_MAX_LINES,
  buildBatchResult,
  capDiffBody,
  finalizeResult,
  finalizeToolResult,
} from "../../src/edit-response.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { createLifecycleHooks } from "../../src/lifecycle-hooks/index.js";
import { loadHashStore } from "../../src/hash-store.js";
import { getServed, sessionKeyFor } from "../../src/served-session/session.js";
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

const FIRST_LINE_HINT = "[Diff truncated: first line exceeds 80.0KB — use read to inspect file]";

function formatSpecSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function specCapDiff(diff: string): { content: string; hint: string | undefined } {
  const lines = diff.split("\n");
  const totalBytes = Buffer.byteLength(diff, "utf-8");
  if (lines.length <= 400 && totalBytes <= 81920) return { content: diff, hint: undefined };
  if (Buffer.byteLength(lines[0]!, "utf-8") > 81920) {
    return { content: "", hint: FIRST_LINE_HINT };
  }
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    if (kept.length === 400) break;
    const lineBytes = Buffer.byteLength(line, "utf-8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > 81920) break;
    kept.push(line);
    bytes += lineBytes;
  }
  return {
    content: kept.join("\n"),
    hint: `[Diff truncated: showing ${kept.length}/${lines.length} lines (${formatSpecSize(bytes)}/${formatSpecSize(totalBytes)}) — re-read file to see full content]`,
  };
}

function showingSpecHint(diff: string): string {
  const capped = specCapDiff(diff);
  if (capped.hint === undefined) throw new Error("spec fixture is not truncated");
  return capped.hint;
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

describe("model diff cap contract", () => {
  it("pins the 400-line and 80 KiB (81920-byte) model diff budgets", () => {
    expect(MODEL_DIFF_MAX_LINES).toBe(400);
    expect(MODEL_DIFF_MAX_BYTES).toBe(81920);
  });
});

describe("capDiffBody boundaries", () => {
  it("leaves a 3-line diff uncapped with no hint", () => {
    const diff = "+a\n-b\n c";
    expect(capDiffBody(diff)).toEqual({ content: diff, hint: undefined });
  });

  it("leaves exactly 400 lines under the byte cap uncapped with no hint", () => {
    const diff = numberedRows(400, "+row").join("\n");
    expect(Buffer.byteLength(diff, "utf-8")).toBe(3491);
    expect(capDiffBody(diff)).toEqual({ content: diff, hint: undefined });
  });

  it("leaves a diff of exactly 81920 UTF-8 bytes uncapped with no hint", () => {
    const diff = `+${"a".repeat(81900)}\n+${"b".repeat(17)}`;
    expect(Buffer.byteLength(diff, "utf-8")).toBe(81920);
    expect(capDiffBody(diff)).toEqual({ content: diff, hint: undefined });
  });

  it("caps a 401-line diff with the exact showing hint", () => {
    const rows = numberedRows(401, "+row");
    const diff = rows.join("\n");
    const head = rows.slice(0, 400).join("\n");
    expect(Buffer.byteLength(head, "utf-8")).toBe(3491);
    expect(Buffer.byteLength(diff, "utf-8")).toBe(3500);
    expect(capDiffBody(diff)).toEqual({
      content: head,
      hint: "[Diff truncated: showing 400/401 lines (3.4KB/3.4KB) — re-read file to see full content]",
    });
  });

  it("returns empty content and the exact first-line hint at 81921 bytes", () => {
    const diff = `-${"x".repeat(81920)}`;
    expect(Buffer.byteLength(diff, "utf-8")).toBe(81921);
    expect(capDiffBody(diff)).toEqual({
      content: "",
      hint: "[Diff truncated: first line exceeds 80.0KB — use read to inspect file]",
    });
  });

  it("fires the byte budget before the line budget on a 2-line 90000-byte diff", () => {
    const diff = `+a\n+${"x".repeat(89996)}`;
    expect(Buffer.byteLength(diff, "utf-8")).toBe(90000);
    expect(capDiffBody(diff)).toEqual({
      content: "+a",
      hint: "[Diff truncated: showing 1/2 lines (2B/87.9KB) — re-read file to see full content]",
    });
  });

  it("counts UTF-8 bytes across multibyte lines when crossing the byte budget", () => {
    const lines = Array.from({ length: 100 }, () => `+${"é".repeat(420)}`);
    const diff = lines.join("\n");
    expect(Buffer.byteLength(lines[0]!, "utf-8")).toBe(841);
    expect(Buffer.byteLength(diff, "utf-8")).toBe(84199);
    const capped = capDiffBody(diff);
    expect(capped.content).toBe(lines.slice(0, 97).join("\n"));
    expect(Buffer.byteLength(capped.content, "utf-8")).toBe(81673);
    expect(capped.hint).toBe(
      "[Diff truncated: showing 97/100 lines (79.8KB/82.2KB) — re-read file to see full content]",
    );
  });
});

describe("finalizeResult and finalizeToolResult cap the model text only", () => {
  const diff = numberedRows(401, "+row").join("\n");
  const head = numberedRows(400, "+row").join("\n");
  const expectedHint =
    "[Diff truncated: showing 400/401 lines (3.4KB/3.4KB) — re-read file to see full content]";

  it("keeps summary before the capped body and hint before untruncated warnings", () => {
    const text = finalizeResult({
      diff,
      summary: "Successfully edited 1 file(s)",
      warnings: ["W1", "W2"],
    });
    expect(text).toBe(`Successfully edited 1 file(s)\n\n${head}\n\n${expectedHint}\n\nW1\nW2`);
  });

  it("caps a summary-less result and keeps warnings after the hint", () => {
    expect(finalizeResult({ diff, warnings: ["W1"] })).toBe(`${head}\n\n${expectedHint}\n\nW1`);
  });

  it("emits summary, first-line hint and warnings when the capped content is empty", () => {
    const huge = `-${"x".repeat(81920)}`;
    const text = finalizeResult({
      diff: huge,
      summary: "Successfully edited 1 file(s)",
      warnings: ["W1"],
    });
    expect(text).toBe(`Successfully edited 1 file(s)\n\n${FIRST_LINE_HINT}\n\nW1`);
    expect(text).not.toContain("\n\n\n");
    expect(finalizeResult({ diff: huge, warnings: ["W1"] })).toBe(`${FIRST_LINE_HINT}\n\nW1`);
  });

  it("guards on the raw empty diff before composition", () => {
    expect(finalizeResult({ diff: "", summary: "S", warnings: ["W1"] })).toBe("\n\nW1");
    expect(finalizeResult({ diff: "", summary: "S" })).toBe("");
  });

  it("caps finalizeToolResult without mutating details.diff or servedRows", () => {
    const servedRows = [{ position: 0, hash: "AAAA" }];
    const details = { diff, summary: "S", warnings: ["W1"], servedRows };
    const before = JSON.stringify(details);
    const result = finalizeToolResult(details);
    expect(result.content[0]?.text).toBe(`S\n\n${head}\n\n${expectedHint}\n\nW1`);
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
      expect(rawDiff.split("\n").length).toBeGreaterThan(400);
      const text = getText(result);
      const hint = showingSpecHint(rawDiff);
      const expected = specCapDiff(rawDiff);
      expect(text.split("\n")[0]).toContain("Successfully edited 1 file(s)");
      expect(text).toContain(expected.content);
      expect(text).toContain(hint);
      expect(text.split("\n").length).toBeLessThanOrEqual(450);
      expect(Buffer.byteLength(expected.content, "utf-8")).toBeLessThanOrEqual(81920);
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
      const { ctx, result } = await rewriteWholeFile(
        cwd,
        "dry.txt",
        path,
        beforeRows,
        afterRows,
        true,
      );
      expect(result.isError, getText(result)).toBeFalsy();
      const rawDiff = result.details.diff as string;
      expect(rawDiff.split("\n").length).toBeGreaterThan(400);
      const text = getText(result);
      const expected = specCapDiff(rawDiff);
      expect(text.split("\n")[0]).toContain("[DRY RUN] Validated 1 file(s)");
      expect(text).toContain(expected.content);
      expect(text).toContain(showingSpecHint(rawDiff));
      expect(text.split("\n").length).toBeLessThanOrEqual(405);
      expect(result.details.dryRun).toBe(true);
      expect(result.details.servedRows).toEqual([]);
      expect(await readFile(path, "utf-8")).toBe(fileContent(beforeRows));

      const hooks = createLifecycleHooks();
      const hooked = await hooks.onToolResult(
        {
          toolName: "edit",
          isError: false,
          input: { file: "dry.txt" },
          details: result.details,
          content: result.content,
        },
        ctx,
      );
      expect(hooked).toBeUndefined();
    });
  });

  it("caps a 90KB single line live edit and replaces its undo with the exact first-line hint", async () => {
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
      const editText = getText(edited);
      expect(editText.split("\n")[0]).toContain("Successfully edited 1 file(s)");
      expect(editText).not.toContain(hugeRow);
      expect(editText).toContain(
        "[Diff truncated: showing 2/3 lines (30B/90.0KB) — re-read file to see full content]",
      );
      expect(edited.details.diff).toContain(hugeRow);
      expect(await readFile(path, "utf-8")).toBe(`${hugeRow}\n`);

      const undone = await undoTool.execute("u1", { path: "huge.txt" }, undefined, undefined, ctx);
      expect(undone.isError, getText(undone)).toBeFalsy();
      const rawDiff = undone.details!.diff;
      expect(Buffer.byteLength(rawDiff.split("\n")[0]!, "utf-8")).toBeGreaterThan(81920);
      const finalText = finalizeToolResult(undone.details!).content[0]?.text ?? "";
      expect(finalText).toBe(FIRST_LINE_HINT);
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
    const hint = showingSpecHint(rawDiff);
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
      expect(rawDiff.split("\n").length).toBeGreaterThan(400);
      const beforeFinalize = JSON.stringify(undoResult.details);
      const expectedHint = showingSpecHint(rawDiff);
      const finalized = finalizeToolResult(undoResult.details!);
      const finalText = finalized.content[0]?.text ?? "";
      expect(finalText).toContain(expectedHint);
      expect(finalText.split("\n").length).toBeLessThanOrEqual(450);
      expect(JSON.stringify(undoResult.details)).toBe(beforeFinalize);
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — no rows in undo details; the restored mirror carries all 600 lines.
      expect(undoResult.details!.servedRows).toBeUndefined();
      expect(getServed(await loadHashStore(), sessionKeyFor(ctx), path)).toHaveLength(600);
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
      expect(undoResult.details!.diff.split("\n").length).toBeLessThanOrEqual(400);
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
      expect(rawDiff.split("\n").length).toBeGreaterThan(400);
      const expectedHint = showingSpecHint(rawDiff);
      const beforeFinalize = JSON.stringify(undoResult.details);
      const finalized = finalizeToolResult(undoResult.details!);
      const finalText = finalized.content[0]?.text ?? "";
      expect(finalText).toContain(expectedHint);
      expect(finalText.split("\n").length).toBeLessThanOrEqual(450);
      expect(JSON.stringify(undoResult.details)).toBe(beforeFinalize);
      expect(undoResult.details!.servedRows).toBeUndefined();
      expect(getServed(await loadHashStore(), sessionKeyFor(ctx), sourcePath)).toHaveLength(600);
      expect(getServed(await loadHashStore(), sessionKeyFor(ctx), targetPath)).toHaveLength(3);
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
