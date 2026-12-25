import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { regEdit } from "../../src/edit";
import { regRead } from "../../src/read";
import { HEADER_CHAIN_MAX_LEVELS } from "../../src/read-expansion/header-name";
import {
  createMarkdownSpanProvider,
  markdownOutlineSymbols,
} from "../../src/read-expansion/markdown-provider";
import { listMarkdownHeadings } from "../../src/read-expansion/markdown-section";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider";
import {
  anchorRows,
  extractHash,
  getText,
  makeFakePiRegistry,
  testSessionManager,
  useTestHome,
  withTempFile,
} from "../support/fixtures";

useTestHome();

const GUIDE = "# Guide\n\nIntro.\n\n## Language\n\nAlpha.\nBeta.\n\n## Next\n\ntail\n";

describe("listMarkdownHeadings", () => {
  it("lists flat and nested ATX headings with section spans", () => {
    expect(listMarkdownHeadings(GUIDE)).toEqual([
      { line: 1, level: 1, title: "Guide", endLine: 12 },
      { line: 5, level: 2, title: "Language", endLine: 9 },
      { line: 10, level: 2, title: "Next", endLine: 12 },
    ]);
  });

  it("ignores headings in backtick and tilde fences and in leading frontmatter", () => {
    const text =
      "---\ntitle: x\n# Not a heading\n---\n# Real\n```\n# fenced\n```\n~~~\n# tilde\n~~~\n## Sub\nbody\n";
    expect(listMarkdownHeadings(text)).toEqual([
      { line: 5, level: 1, title: "Real", endLine: 13 },
      { line: 12, level: 2, title: "Sub", endLine: 13 },
    ]);
  });

  it("returns an empty list when there are no headings", () => {
    expect(listMarkdownHeadings("plain\ntext\n")).toEqual([]);
    expect(listMarkdownHeadings("```\n# fenced\n```\n")).toEqual([]);
  });

  it("refuses the file for a Setext heading", () => {
    expect(listMarkdownHeadings("# A\n\nTitle\n===\n")).toBeNull();
    expect(listMarkdownHeadings("Title\n---\n\n# A\n")).toBeNull();
  });

  it("refuses the file for an unclosed fence", () => {
    expect(listMarkdownHeadings("# A\n```\n# B\n")).toBeNull();
    expect(listMarkdownHeadings("# A\n~~~\n# B\n")).toBeNull();
  });
});

describe("markdownOutlineSymbols", () => {
  it("serves one section row per heading with outermost-first chains", () => {
    expect(markdownOutlineSymbols(GUIDE)).toEqual([
      {
        name: "Guide",
        kind: "section",
        line: 1,
        startLine: 1,
        endLine: 12,
        exported: false,
        chain: [{ name: "Guide", kind: "section", startLine: 1, endLine: 12, exported: false }],
      },
      {
        name: "Language",
        kind: "section",
        line: 5,
        startLine: 5,
        endLine: 9,
        exported: false,
        chain: [
          { name: "Guide", kind: "section", startLine: 1, endLine: 12, exported: false },
          { name: "Language", kind: "section", startLine: 5, endLine: 9, exported: false },
        ],
      },
      {
        name: "Next",
        kind: "section",
        line: 10,
        startLine: 10,
        endLine: 12,
        exported: false,
        chain: [
          { name: "Guide", kind: "section", startLine: 1, endLine: 12, exported: false },
          { name: "Next", kind: "section", startLine: 10, endLine: 12, exported: false },
        ],
      },
    ]);
  });

  it("caps the chain at HEADER_CHAIN_MAX_LEVELS, innermost kept", () => {
    const symbols = markdownOutlineSymbols("# L1\n## L2\n### L3\n#### L4\n##### L5\nbody\n");
    expect(symbols).toHaveLength(5);
    expect(symbols[2]!.chain.map((level) => level.name)).toEqual(["L1", "L2", "L3"]);
    const deepest = symbols.at(-1)!;
    expect(deepest.chain).toHaveLength(HEADER_CHAIN_MAX_LEVELS);
    expect(deepest.chain.map((level) => level.name)).toEqual(["L3", "L4", "L5"]);
  });

  it("pops siblings and shallower headings from the chain", () => {
    const symbols = markdownOutlineSymbols("# A\n### C\n## B\n");
    expect(symbols.map((symbol) => symbol.chain.map((level) => level.name))).toEqual([
      ["A"],
      ["A", "C"],
      ["A", "B"],
    ]);
    expect(symbols[1]).toMatchObject({ line: 2, startLine: 2, endLine: 2 });
  });

  it("yields no symbols for empty, Setext, and unclosed-fence files", () => {
    expect(markdownOutlineSymbols("plain\n")).toEqual([]);
    expect(markdownOutlineSymbols("Title\n===\n")).toEqual([]);
    expect(markdownOutlineSymbols("# A\n```\n# B\n")).toEqual([]);
  });
});

describe("markdown outline through the providers", () => {
  it("answers outline(.md) and declines other paths on the markdown provider", async () => {
    const provider = createMarkdownSpanProvider({
      readTextFile: async () => GUIDE,
    });
    expect((await provider.outline("guide.markdown")).map((symbol) => symbol.name)).toEqual([
      "Guide",
      "Language",
      "Next",
    ]);
    expect(await provider.outline("guide.txt")).toEqual([]);
  });

  it("routes .md to the markdown outline and keeps other paths on the AST seam", async () => {
    const provider = createReadSpanProvider({
      readTextFile: async () => GUIDE,
      runtimeAvailable: async () => false,
    });
    expect((await provider.outline("guide.md")).map((symbol) => symbol.kind)).toEqual([
      "section",
      "section",
      "section",
    ]);
    expect(await provider.outline("notes.txt")).toEqual([]);
  });
});

type Tool = {
  execute(
    callId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ): Promise<{ content: Array<{ text?: string }> }>;
};

function toolsWithReadProvider(provider: ReturnType<typeof createReadSpanProvider>): {
  readTool: Tool;
  editTool: Tool;
} {
  const { pi, getTool } = makeFakePiRegistry();
  regRead(pi, { spanProvider: provider });
  regEdit(pi);
  return { readTool: getTool("read") as Tool, editTool: getTool("edit") as Tool };
}

describe("read mode outline on Markdown", () => {
  it("serves heading lines as leased anchors and edits one without reading the body", async () => {
    await withTempFile("guide.md", GUIDE, async ({ cwd, path }) => {
      const { readTool, editTool } = toolsWithReadProvider(createReadSpanProvider());
      const ctx = { cwd, ui: { notify() {} }, sessionManager: testSessionManager };
      const result = await readTool.execute(
        "r1",
        { file: "guide.md", mode: "outline" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(result);
      expect(text.split("\n")[0]).toBe("[guide.md (outline, 12 lines)]");
      expect(text.split("\n").filter((line) => line.startsWith("[L"))).toEqual([
        "[L1 · section Guide (1-12)]",
        "[L5 · section Guide > section Language (5-9)]",
        "[L10 · section Guide > section Next (10-12)]",
      ]);
      expect(anchorRows(text).map((row) => row.slice(row.indexOf("│") + 1))).toEqual([
        "# Guide",
        "## Language",
        "## Next",
      ]);
      expect(text).not.toContain("Alpha.");

      const [first] = anchorRows(text);
      const edited = await editTool.execute(
        "e1",
        {
          file: "guide.md",
          edits: [
            {
              at: "in-place",
              anchor_from: extractHash(first!),
              anchor_to: extractHash(first!),
              text: "# Handbook",
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(edited)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toContain("# Handbook\n");
    });
  });

  it("names the miss for Setext and heading-less Markdown files", async () => {
    for (const [name, content] of [
      ["setext.md", "Title\n===\n\n# A\n"],
      ["empty.md", "plain\ntext\n"],
      ["unclosed.md", "# A\n```\n# B\n"],
    ] as const) {
      await withTempFile(name, content, async ({ cwd }) => {
        const { readTool } = toolsWithReadProvider(createReadSpanProvider());
        const result = await readTool.execute(
          "r1",
          { file: name, mode: "outline" },
          undefined,
          undefined,
          { cwd, ui: { notify() {} }, sessionManager: testSessionManager },
        );
        const text = getText(result);
        expect(anchorRows(text)).toEqual([]);
        expect(text).toContain("[No symbols found.]");
      });
    }
  });
});
