import { readFile, symlink, truncate } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_BYTES, SERVED_MAX_LINES } from "../../src/constants";
import { regEdit } from "../../src/edit";
import { regRead } from "../../src/read";
import { HEADER_CHAIN_MAX_LEVELS, sanitizeHeaderName } from "../../src/read-expansion/header-name";
import { formatOutlineRowHeader } from "../../src/read-expansion/outline-row-header";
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
  withTempSubdir,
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

  it("refuses the file for unclosed leading frontmatter", () => {
    expect(listMarkdownHeadings("---\n# yaml comment\n# Real\n")).toBeNull();
  });

  it("preserves ATX recognition and closing-hash cleanup", () => {
    const titles = (text: string) => listMarkdownHeadings(text)?.map((h) => [h.level, h.title]);
    expect(titles("# Title ##\n")).toEqual([[1, "Title"]]);
    expect(titles("# Title#\n")).toEqual([[1, "Title#"]]);
    expect(titles("# ##\n")).toEqual([[1, "##"]]);
    expect(titles("# A ## B ##\n")).toEqual([[1, "A ## B"]]);
    expect(titles("# \n")).toEqual([[1, "(untitled)"]]);
    expect(titles("   ###  Indented\t##  \n")).toEqual([[3, "Indented"]]);
    expect(titles("##\tTabbed\n")).toEqual([[2, "Tabbed"]]);
    expect(listMarkdownHeadings("####### Too deep\n")).toEqual([]);
    expect(listMarkdownHeadings("    # Code block\n")).toEqual([]);
    expect(listMarkdownHeadings("#NoSpace\n")).toEqual([]);
  });

  it("parses a heading line with a huge whitespace run in bounded time", () => {
    const spaced = `#${" ".repeat(50_000)}x\nbody\n`;
    const started = performance.now();
    expect(listMarkdownHeadings(spaced)).toEqual([{ line: 1, level: 1, title: "x", endLine: 2 }]);
    expect(listMarkdownHeadings(`#${" ".repeat(50_000)}\n`)).toEqual([
      { line: 1, level: 1, title: "(untitled)", endLine: 1 },
    ]);
    expect(listMarkdownHeadings(`# Title${" ".repeat(50_000)}##  \n`)).toEqual([
      { line: 1, level: 1, title: "Title", endLine: 1 },
    ]);
    expect(performance.now() - started).toBeLessThan(1_000);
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

describe("markdown outline default-read guard", () => {
  it("declines oversized files via the stat seam and on disk", async () => {
    await withTempFile("guide.md", GUIDE, async ({ path }) => {
      const oversized = createMarkdownSpanProvider({
        statFile: async () => ({ isFile: () => true, size: MAX_BYTES + 1 }),
      });
      expect(await oversized.outline(path)).toEqual([]);
      await truncate(path, MAX_BYTES + 1);
      expect(await createMarkdownSpanProvider().outline(path)).toEqual([]);
    });
  });

  it("declines non-regular files via the stat seam and a real directory", async () => {
    await withTempFile("guide.md", GUIDE, async ({ path }) => {
      const notFile = createMarkdownSpanProvider({
        statFile: async () => ({ isFile: () => false, size: 0 }),
      });
      expect(await notFile.outline(path)).toEqual([]);
    });
    await withTempSubdir("dir.md", async ({ path }) => {
      expect(await createMarkdownSpanProvider().outline(path)).toEqual([]);
    });
  });

  it("declines a symlink to a character device but serves a symlink to a regular file", async () => {
    await withTempFile("guide.md", GUIDE, async ({ cwd, path }) => {
      const deviceLink = join(cwd, "zero.md");
      await symlink("/dev/zero", deviceLink);
      expect(await createMarkdownSpanProvider().outline(deviceLink)).toEqual([]);
      const fileLink = join(cwd, "link.md");
      await symlink(path, fileLink);
      expect((await createMarkdownSpanProvider().outline(fileLink)).map((s) => s.name)).toEqual([
        "Guide",
        "Language",
        "Next",
      ]);
    });
  });

  it("declines when the opened handle is not a regular file despite a stat seam claiming otherwise", async () => {
    await withTempSubdir("dir.md", async ({ path }) => {
      const lyingStat = createMarkdownSpanProvider({
        statFile: async () => ({ isFile: () => true, size: 1 }),
      });
      expect(await lyingStat.outline(path)).toEqual([]);
    });
  });
  it("declines a many-small-lines file past the served line budget on disk", async () => {
    await withTempFile("many.md", "# a\n".repeat(SERVED_MAX_LINES + 1), async ({ path }) => {
      const started = performance.now();
      expect(await createMarkdownSpanProvider().outline(path)).toEqual([]);
      expect(performance.now() - started).toBeLessThan(1_000);
    });
  });

  it("serves files at and below the served line budget on disk", async () => {
    await withTempFile(
      "at.md",
      `${"body\n".repeat(SERVED_MAX_LINES - 1)}# Heading`,
      async ({ path }) => {
        expect((await createMarkdownSpanProvider().outline(path)).map((s) => s.name)).toEqual([
          "Heading",
        ]);
      },
    );
    await withTempFile(
      "below.md",
      `${"body\n".repeat(SERVED_MAX_LINES - 2)}# Heading`,
      async ({ path }) => {
        expect((await createMarkdownSpanProvider().outline(path)).map((s) => s.name)).toEqual([
          "Heading",
        ]);
      },
    );
  });

  it("counts a trailing unterminated line toward the visible-line budget", async () => {
    await withTempFile(
      "trailing.md",
      `# Heading\n${"body\n".repeat(SERVED_MAX_LINES - 1)}tail`,
      async ({ path }) => {
        expect(await createMarkdownSpanProvider().outline(path)).toEqual([]);
      },
    );
  });

  it("declines CR-only files past the visible-line budget and serves them at it", async () => {
    await withTempFile(
      "cr-at.md",
      `# Heading\r${"body\r".repeat(SERVED_MAX_LINES - 1)}`,
      async ({ path }) => {
        expect((await createMarkdownSpanProvider().outline(path)).map((s) => s.name)).toEqual([
          "Heading",
        ]);
      },
    );
    await withTempFile(
      "cr-over.md",
      `# Heading\r${"body\r".repeat(SERVED_MAX_LINES)}`,
      async ({ path }) => {
        expect(await createMarkdownSpanProvider().outline(path)).toEqual([]);
      },
    );
  });

  it("declines CRLF files past the visible-line budget and serves them at it", async () => {
    await withTempFile(
      "crlf-at.md",
      `# Heading\r\n${"body\r\n".repeat(SERVED_MAX_LINES - 1)}`,
      async ({ path }) => {
        expect((await createMarkdownSpanProvider().outline(path)).map((s) => s.name)).toEqual([
          "Heading",
        ]);
      },
    );
    await withTempFile(
      "crlf-over.md",
      `# Heading\r\n${"body\r\n".repeat(SERVED_MAX_LINES)}`,
      async ({ path }) => {
        expect(await createMarkdownSpanProvider().outline(path)).toEqual([]);
      },
    );
  });

  it("counts a CRLF split across the 64 KiB read chunk boundary once", async () => {
    const content = `${"x".repeat(64 * 1024 - 1)}\r\n${"body\r\n".repeat(SERVED_MAX_LINES - 2)}# Heading`;
    await withTempFile("crlf-split.md", content, async ({ path }) => {
      expect((await createMarkdownSpanProvider().outline(path)).map((s) => s.name)).toEqual([
        "Heading",
      ]);
    });
  });
});

describe("sanitizeHeaderName", () => {
  it("strips brackets and controls, collapses whitespace, and caps at 60 code points", () => {
    expect(sanitizeHeaderName("  evil]\n[L1 \u0001\u200Bfunction   x  ")).toBe(
      "evil L1 function x",
    );
    expect(sanitizeHeaderName("😀".repeat(70))).toBe("😀".repeat(60));
    expect(sanitizeHeaderName(`${"\u200B".repeat(100)}${"a".repeat(70)}`)).toBe("a".repeat(60));
    expect(sanitizeHeaderName("   \t  ")).toBe("");
  });

  // Ref: docs/adr/0016-outline-mode-point-anchors.md — former regex pipeline: brackets stripped, whitespace collapsed, Cc/Cf stripped (Cf breaks a run), trimmed, capped at 60 code points.
  it.each([
    ["empty input", "", ""],
    ["whitespace-only input", " \t\n ", ""],
    ["controls-only input", " \u200B\u0001 ", ""],
    ["brackets stripped", "[a]b[c]", "abc"],
    ["bracket inside a whitespace run does not break it", "a [ b", "a b"],
    ["bracket after a space", "a ]b", "a b"],
    ["whitespace runs collapse", "a \t\n  b", "a b"],
    ["unicode whitespace collapses", "a\u00A0\u2003\u2028b", "a b"],
    ["Cc controls stripped", "a\u0001\u001Fb", "ab"],
    ["NEL (Cc but not JS whitespace) stripped", "a\u0085b", "ab"],
    ["Cf controls stripped", "a\u200B\u200E\u2060b", "ab"],
    ["Cf breaks a whitespace run", "a \u200B b", "a  b"],
    ["FEFF counts as whitespace", "a\uFEFFb", "a b"],
    ["kept prefix caps at 60 code points", "a".repeat(70), "a".repeat(60)],
    [
      "emoji cap counts code points, not UTF-16 units",
      `${"a".repeat(59)}\u{1F600}\u{1F600}`,
      `${"a".repeat(59)}\u{1F600}`,
    ],
    ["outer whitespace trimmed", "  a b  ", "a b"],
  ])("matches the former regex pipeline: %s", (_label, input, expected) => {
    expect(sanitizeHeaderName(input)).toBe(expected);
  });

  it("formats many rows under a huge ancestor title in bounded time", () => {
    const hugeTitle = "a".repeat(1_000_000);
    const text = `# ${hugeTitle}\n${"## Sub\n".repeat(500)}`;
    const symbols = markdownOutlineSymbols(text);
    const started = performance.now();
    const headers = symbols.map(formatOutlineRowHeader);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(headers[0]).toBe(`[L1 · section ${"a".repeat(60)} (1-501)]`);
    expect(headers[1]).toBe(`[L2 · section ${"a".repeat(60)} > section Sub]`);
    expect(headers.at(-1)).toContain("section Sub");
  });

  it("formats many rows under a skipped-heavy ancestor title in bounded time", () => {
    // Ref: docs/adr/0016-outline-mode-point-anchors.md — skipped code points never collect output, so the 60-code-point early stop cannot rescue this title; without the memo each row rescans it whole.
    const skippedTitle = `a${" ".repeat(80_000)}${"\u200B".repeat(80_000)}${"[".repeat(40_000)}b`;
    const text = `# ${skippedTitle}\n${"## Sub\n".repeat(500)}`;
    const symbols = markdownOutlineSymbols(text);
    // Ref: docs/adr/0016-outline-mode-point-anchors.md — one level object per ancestor is reused across descendant rows, which is what the memo keys on.
    expect(symbols[1]!.chain[0]).toBe(symbols[0]!.chain[0]);
    const started = performance.now();
    const headers = symbols.map(formatOutlineRowHeader);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(headers[0]).toBe("[L1 \u00B7 section a b (1-501)]");
    expect(headers[1]).toBe("[L2 \u00B7 section a b > section Sub]");
    expect(headers.at(-1)).toContain("section a b > section Sub");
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
      expect(text.split("\n").filter((line) => line.startsWith("[\u2026"))).toEqual([
        "[\u2026 3 lines folded]",
        "[\u2026 4 lines folded]",
      ]);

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
      expect(await readFile(path, "utf-8")).toBe(GUIDE.replace("# Guide", "# Handbook"));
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
