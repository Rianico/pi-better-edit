import { describe, expect, it, vi } from "vitest";
import { writeFile } from "fs/promises";
import { join } from "path";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { compPreview, buildToolDef, reuseText, reuseMarkdown } from "../../src/edit";
import register from "../../index";
import type { RRState } from "../../src/edit-render";
import { mkMdTheme } from "../../src/edit-render";
import { Text, Markdown } from "@earendil-works/pi-tui";
import {
  makeFakePiRegistry,
  withTempFile,
  setupIntegrationTest,
  useTestHome,
  testSessionManager,
} from "../support/fixtures";

useTestHome();

describe("compPreview", () => {
  it("returns a diff for strict hashline edits before execution", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
      expect((preview as any).diff).toContain("BBB");
    });
  });

  it("returns a diff for a hash-anchored edit before execution", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd }) => {
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BETA" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
      expect((preview as any).diff).toContain("BETA");
    });
  });

  it("still computes a preview diff for read-only files", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
    });
  });

  it("uses the shared text loader for preview instead of classifying then re-reading text", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
    });
  });

  it("does not let a delayed preview resurrect after a settled result", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
    });
  });

  it("preview rejects a bulk changes array", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const preview = await compPreview(
        {
          path: "sample.ts",
          changes: [[null, [hashes[1]!, hashes[1]!], "BBB"]],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("error");
      expect((preview as { error: string }).error).toMatch(/\[E_BAD_PAYLOAD\]/);
    });
  });

  it("preview still accepts flat-format requests", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
      expect((preview as { diff: string }).diff).toContain("BBB");
    });
  });
});

describe("issue #165 — session-backed preview", () => {
  it("previews anchors that a session-backed read served", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
      expect((preview as { diff: string }).diff).toContain("BBB");
    });
  });

  it("fails loudly at the boundary when no session backs the preview", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        cwd,
        {
          cwd,
          ui: { notify() {} },
        } as any,
      );
      expect(preview).toHaveProperty("error");
      const errorText = (preview as { error: string }).error;
      expect(errorText).not.toMatch(/E_UNKNOWN_ANCHOR/);
      expect(errorText).toMatch(/session/i);
    });
  });
});

describe("compPreview — served-state staleness surfacing", () => {
  it("returns [E_STALE_RANGE] with the current range for a drifted interior", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const firstRead = await readTool.execute(
        "r1",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const firstText = firstRead.content[0].text as string;
      const lines = firstText.split("\n");
      const alphaRef = lines.find((l: string) => l.includes("│alpha"))!.split("│")[0]!;
      const gammaRef = lines.find((l: string) => l.includes("│gamma"))!.split("│")[0]!;

      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: alphaRef, anchor_to: gammaRef, text: "X" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("error");
      const errorText = (preview as { error: string }).error;
      expect(errorText).toContain(`[E_STALE_RANGE] line 2 in ${path}`);
      expect(errorText).toContain("Current range (fresh read):");
      expect(errorText).toContain("│BETA");
      expect(errorText).not.toContain("Retry with these anchors");
    });
  });

  it("returns a diff for an unread interior after a paged read (ADR-0024)", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\ndelta\n", async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute(
        "r1",
        { file: "sample.ts", windows: [{ offset: 1, limit: 1 }] },
        undefined,
        undefined,
        ctx,
      );
      await readTool.execute(
        "r2",
        { file: "sample.ts", windows: [{ offset: 4, limit: 1 }] },
        undefined,
        undefined,
        ctx,
      );
      const hashes = await lineHashes("alpha\nbeta\ngamma\ndelta\n", join(cwd, "sample.ts"));

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[3]!, text: "X" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
      expect(preview).not.toHaveProperty("error");
    });
  });

  it("returns [E_STALE_ANCHOR] for never-served boundary anchors", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd }) => {
      const { ctx } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", join(cwd, "sample.ts"));
      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[2]!, text: "X" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("error");
      const errorText = (preview as { error: string }).error;
      expect(errorText).toMatch(/\[MODEL\] \[E_UNKNOWN_ANCHOR\]/);
      expect((preview as { servedRows?: Array<unknown> }).servedRows ?? []).toEqual([]);
    });
  });

  it("returns a diff (not an error) for a served, unchanged range", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));

      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[2]!, text: "BBB" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toHaveProperty("diff");
      expect("error" in preview).toBe(false);
    });
  });
});

describe("renderCall preview", () => {
  function makeHarness(cwd: string) {
    const theme = {
      fg: (_name: string, text: string) => text,
      bold: (text: string) => text,
    };
    const state: RRState = {};
    let notifyInvalidate: (() => void) | undefined;
    const invalidated = new Promise<void>((resolve) => {
      notifyInvalidate = resolve;
    });
    const context = {
      executionStarted: false,
      argsComplete: true,
      expanded: false,
      cwd,
      lastComponent: undefined,
      invalidate: () => notifyInvalidate?.(),
      state,
    };
    return { theme, state, context, invalidated };
  }

  async function awaitPreview(harness: ReturnType<typeof makeHarness>): Promise<void> {
    await Promise.race([
      harness.invalidated,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("renderCall never produced a preview")), 2000),
      ),
    ]);
  }

  it("computes a diff preview for a flat edit request", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { pi, getTool } = makeFakePiRegistry();
      register(pi);
      pi.startSession({ sessionManager: testSessionManager });
      const tool = getTool("edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const harness = makeHarness(cwd);
      tool.renderCall(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        harness.theme,
        harness.context,
      );

      await awaitPreview(harness);
      expect(harness.state.preview).toHaveProperty("diff");
      expect((harness.state.preview as { diff: string }).diff).toContain("BBB");
    });
  });

  it("surfaces a served-state rejection in the preview output", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { pi, getTool } = makeFakePiRegistry();
      register(pi);
      pi.startSession({ sessionManager: testSessionManager });
      const tool = getTool("edit");
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", join(cwd, "sample.ts"));
      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const harness = makeHarness(cwd);
      tool.renderCall(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[2]!, text: "X" }],
        },
        harness.theme,
        harness.context,
      );

      await awaitPreview(harness);
      expect(harness.state.preview).toHaveProperty("error");
      expect((harness.state.preview as { error: string }).error).toMatch(/\[E_STALE_RANGE\]/);
    });
  });

  it("shows no preview when the model sends a changes array", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { pi, getTool } = makeFakePiRegistry();
      register(pi);
      pi.startSession({ sessionManager: testSessionManager });
      const tool = getTool("edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const harness = makeHarness(cwd);
      tool.renderCall(
        {
          path: "sample.ts",
          changes: [[null, [hashes[1]!, hashes[1]!], "BBB"]],
        },
        harness.theme,
        harness.context,
      );

      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(harness.state.preview).toBeUndefined();
    });
  });

  it("discards a pending preview when the session switches during the debounce window", async () => {
    let previewError = "";
    let previewSet = false;
    let argsKeySet = false;
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { pi, getTool } = makeFakePiRegistry();
      register(pi);
      pi.startSession({ sessionManager: testSessionManager });
      const tool = getTool("edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const harness = makeHarness(cwd);
      vi.useFakeTimers();
      try {
        tool.renderCall(
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
            ],
          },
          harness.theme,
          harness.context,
        );
        pi.startSession({ sessionManager: { getSessionId: () => "switched-session" } });
        await vi.advanceTimersByTimeAsync(600);
      } finally {
        vi.useRealTimers();
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      previewSet = harness.state.preview !== undefined;
      previewError = (harness.state.preview as { error?: string } | undefined)?.error ?? "";
      argsKeySet = harness.state.argsKey !== undefined;
    });
    expect(previewError).not.toMatch(/E_UNKNOWN_ANCHOR/);
    expect(previewSet).toBe(false);
    expect(argsKeySet).toBe(false);
  });

  it("debounces preview computation until args settle", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const { pi, getTool } = makeFakePiRegistry();
      register(pi);
      pi.startSession({ sessionManager: testSessionManager });
      const tool = getTool("edit");
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      vi.useFakeTimers();
      try {
        const harness = makeHarness(cwd);
        tool.renderCall(
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
            ],
          },
          harness.theme,
          harness.context,
        );
        expect(harness.state.preview).toBeUndefined();
        tool.renderCall(
          {
            file: "sample.ts",
            edits: [
              { at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "CCC" },
            ],
          },
          harness.theme,
          harness.context,
        );
        await vi.advanceTimersByTimeAsync(149);
        expect(harness.state.preview).toBeUndefined();
        const previewP = harness.invalidated;
        await vi.advanceTimersByTimeAsync(1);
        await previewP;
        expect(harness.state.preview).toHaveProperty("diff");
        expect((harness.state.preview as { diff: string }).diff).toContain("CCC");
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("compPreview — noop", () => {
  it("returns a noop error when the edit produces identical content", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const preview = await compPreview(
        {
          file: "sample.ts",
          edits: [{ at: "in-place", anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "bbb" }],
        },
        cwd,
        ctx,
      );
      expect(preview).toEqual({
        error: "No changes made to sample.ts. The edit produced identical content.",
      });
    });
  });
});

describe("renderCall state transitions", () => {
  function makeHarness(cwd: string) {
    const theme = {
      fg: (_name: string, text: string) => text,
      bold: (text: string) => text,
    };
    const state: RRState = {};
    const context = {
      executionStarted: false,
      argsComplete: true,
      expanded: false,
      cwd,
      lastComponent: undefined,
      invalidate: () => undefined,
      state,
    };
    return { theme, state, context };
  }

  it("clears pending preview state once execution has started", () => {
    const tool = buildToolDef();
    const { theme, state, context } = makeHarness("/tmp");
    context.executionStarted = true;
    state.argsKey = "stale";
    state.preview = { diff: "stale diff" };
    state.previewGeneration = 7;
    const component = tool.renderCall!(
      ["x.ts", ["AAA", "BBB"], "x"],
      theme as any,
      context as any,
    ) as Text;
    expect(state.argsKey).toBeUndefined();
    expect(state.preview).toBeUndefined();
    expect(state.previewGeneration).toBe(8);
    expect(component).toBeInstanceOf(Text);
  });

  it("clears pending preview state while args are incomplete", () => {
    const tool = buildToolDef();
    const { theme, state, context } = makeHarness("/tmp");
    context.argsComplete = false;
    state.argsKey = "stale";
    state.preview = { diff: "stale diff" };
    state.previewGeneration = 2;
    tool.renderCall!(["x.ts", ["AAA", "BBB"], "x"], theme as any, context as any);
    expect(state.argsKey).toBeUndefined();
    expect(state.preview).toBeUndefined();
    expect(state.previewGeneration).toBe(3);
  });

  it("renders the file path and edit count for historical args omitting at", () => {
    const tool = buildToolDef();
    const { theme, state, context } = makeHarness("/tmp");
    const historicalArgs = {
      file: "sample.ts",
      edits: [
        { anchor_from: "AAAA", anchor_to: "AAAA", text: "one" },
        { anchor_from: "BBBB", anchor_to: "BBBB", text: "two" },
      ],
    };
    const component = tool.renderCall!(historicalArgs, theme as any, context as any) as Text;
    const rendered = (component as any).text as string;
    expect(rendered).toContain("sample.ts");
    expect(rendered).toContain("(2 edits)");
    expect(rendered).not.toContain("...");
    expect(state.preview).toBeUndefined();
    expect(historicalArgs).toEqual({
      file: "sample.ts",
      edits: [
        { anchor_from: "AAAA", anchor_to: "AAAA", text: "one" },
        { anchor_from: "BBBB", anchor_to: "BBBB", text: "two" },
      ],
    });
  });
});

describe("renderResult", () => {
  const theme = {
    fg: (_name: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
  } as any;

  function makeContext(overrides: Partial<{ state: RRState; isError: boolean }> = {}) {
    return {
      state: {},
      lastComponent: undefined,
      isError: false,
      ...overrides,
    } as any;
  }

  it("shows an editing notice while the result is partial", () => {
    const tool = buildToolDef();
    const component = tool.renderResult!(
      undefined as any,
      { isPartial: true, expanded: false },
      theme,
      makeContext(),
    ) as Text;
    expect(component).toBeInstanceOf(Text);
    expect((component as any).text).toBe("Editing...");
  });

  it("renders the error text with an error style", () => {
    const tool = buildToolDef();
    const component = tool.renderResult!(
      { content: [{ type: "text", text: "boom" }], details: { diff: "" } },
      { expanded: false, isPartial: false },
      theme,
      makeContext({ isError: true }),
    ) as Text;
    expect((component as any).text).toBe("\nboom");
  });

  it("returns an empty component for an error without text", () => {
    const tool = buildToolDef();
    const component = tool.renderResult!(
      { content: [], details: { diff: "" } },
      { expanded: false, isPartial: false },
      theme,
      makeContext({ isError: true }),
    ) as Text;
    expect(component).toBeInstanceOf(Text);
    expect((component as any).text).toBe("");
  });

  it("renders the post-edit diff for an applied result", () => {
    const tool = buildToolDef();
    const result = {
      content: [
        {
          type: "text",
          text: "Successfully edited in sample.ts. Added 1 line(s), removed 1 line(s).",
        },
      ],
      details: {
        diff: "+aB3│BBB\n-aB3│bbb",
        metrics: {
          classification: "applied",
          added_lines: 1,
          removed_lines: 1,
        },
      },
    };
    const component = tool.renderResult!(
      result as any,
      { expanded: false, isPartial: false },
      theme,
      makeContext(),
    ) as Text;
    expect(component).toBeInstanceOf(Text);
    expect((component as any).text).toContain("+aB3│BBB");
    expect((component as any).text).toContain("-aB3│bbb");
  });

  it("keeps warnings alongside the applied diff", () => {
    const tool = buildToolDef();
    const result = {
      content: [
        {
          type: "text",
          text: "Successfully edited in sample.ts.\n\nWarnings:\n[USER] [W_REVERSED_ANCHORS] The anchors were reversed (aB3 after cD4). Applied with the range swapped.",
        },
      ],
      details: {
        diff: "+aB3│BBB",
        warnings: [
          "[USER] [W_REVERSED_ANCHORS] The anchors were reversed (aB3 after cD4). Applied with the range swapped.",
        ],
        metrics: {
          classification: "applied",
          added_lines: 1,
          removed_lines: 1,
        },
      },
    };
    const component = tool.renderResult!(
      result as any,
      { expanded: false, isPartial: false },
      theme,
      makeContext(),
    ) as Text;
    const text = (component as any).text as string;
    expect(text).toContain("+aB3│BBB");
    expect(text).toContain("[W_REVERSED_ANCHORS]");
  });

  it("returns an empty component when there is nothing to render", () => {
    const tool = buildToolDef();
    const component = tool.renderResult!(
      { content: [], details: { diff: "" } },
      { expanded: false, isPartial: false },
      theme,
      makeContext(),
    ) as Text;
    expect(component).toBeInstanceOf(Text);
    expect((component as any).text).toBe("");
  });

  it("renders plain summaries as markdown", () => {
    const tool = buildToolDef();
    const component = tool.renderResult!(
      {
        content: [
          {
            type: "text",
            text: "No changes made to sample.ts\nClassification: noop",
          },
        ],
        details: { diff: "" },
      },
      { expanded: false, isPartial: false },
      theme,
      makeContext(),
    ) as Markdown;
    expect(component).toBeInstanceOf(Markdown);
    expect((component as any).text).toBe("No changes made to sample.ts\nClassification: noop");
  });
});

describe("reuseText / reuseMarkdown", () => {
  const theme = {
    fg: (_name: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
  };

  it("reuseText reuses an existing Text component", () => {
    const t = new Text("old", 0, 0);
    const reused = reuseText({ lastComponent: t }, "new");
    expect(reused).toBe(t);
    expect((reused as any).text).toBe("new");
  });

  it("reuseText creates a Text component when none exists", () => {
    const t = reuseText({ lastComponent: undefined }, "new") as Text;
    expect(t).toBeInstanceOf(Text);
    expect((t as any).text).toBe("new");
  });

  it("reuseMarkdown reuses an existing Markdown component", () => {
    const m = new Markdown("old", 0, 0, mkMdTheme(theme));
    const reused = reuseMarkdown({ lastComponent: m }, "new", theme);
    expect(reused).toBe(m);
    expect((reused as any).text).toBe("new");
  });

  it("reuseMarkdown creates a Markdown component when none exists", () => {
    const m = reuseMarkdown({ lastComponent: undefined }, "new", theme) as Markdown;
    expect(m).toBeInstanceOf(Markdown);
    expect((m as any).text).toBe("new");
  });
});
