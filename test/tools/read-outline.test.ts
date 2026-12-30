import { describe, expect, it } from "vitest";
import { Compile } from "typebox/compile";
import { MAX_READ_WINDOWS } from "../../src/constants";
import { OUTLINE_IGNORED_WINDOWS_WARNING } from "../../src/file-content/admission";
import { regEdit } from "../../src/edit";
import { readToolSchema, regRead } from "../../src/read";
import type { OutlineSymbol } from "../../src/read-expansion/provider-contract";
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

type Tool = {
  execute(
    callId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ): Promise<{ content: Array<{ text?: string }> }>;
};

function toolsWithOutline(symbols: readonly OutlineSymbol[] | undefined): {
  readTool: Tool;
  editTool: Tool;
} {
  const { pi, getTool } = makeFakePiRegistry();
  const provider = {
    enclosingChain: async () => null,
    ...(symbols === undefined ? {} : { outline: async () => symbols }),
  };
  regRead(pi, { spanProvider: provider });
  regEdit(pi);
  return { readTool: getTool("read") as Tool, editTool: getTool("edit") as Tool };
}

function ctxFor(cwd: string): unknown {
  return { cwd, ui: { notify() {} }, sessionManager: testSessionManager };
}

const SAMPLE = `const VERSION = "1.0";
function helper() {
  return VERSION;
}
export class Rectangle {
  area(): number {
    return 1;
  }
}
export function create(): number {
  return 1;
}
`;

function outlineLevel(
  name: string,
  kind: OutlineSymbol["kind"],
  startLine: number,
  endLine: number,
  exported = false,
) {
  return { name, kind, startLine, endLine, exported };
}

function outlineRow(
  name: string,
  kind: OutlineSymbol["kind"],
  line: number,
  endLine = line,
  exported = false,
  enclosing?: ReturnType<typeof outlineLevel>,
): OutlineSymbol {
  const self = outlineLevel(name, kind, line, endLine, exported);
  return {
    name,
    kind,
    line,
    startLine: line,
    endLine,
    exported,
    chain: enclosing === undefined ? [self] : [enclosing, self],
  };
}

const SYMBOLS: readonly OutlineSymbol[] = [
  outlineRow("VERSION", "constant", 1),
  outlineRow("helper", "function", 2, 4),
  outlineRow("Rectangle", "class", 5, 9, true),
  outlineRow("area", "method", 6, 8, false, outlineLevel("Rectangle", "class", 5, 9, true)),
  outlineRow("create", "function", 10, 12, true),
];

describe("read mode outline", () => {
  it("serves declaration lines as leased point anchors, interiors unserved", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool, editTool } = toolsWithOutline(SYMBOLS);
      const ctx = ctxFor(cwd);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline" },
        undefined,
        undefined,
        ctx,
      );
      const text = getText(result);
      expect(text.split("\n")[0]).toBe("[sample.ts (outline, 12 lines)]");
      expect(anchorRows(text).map((row) => row.slice(row.indexOf("│") + 1))).toEqual([
        'const VERSION = "1.0";',
        "function helper() {",
        "export class Rectangle {",
        "  area(): number {",
        "export function create(): number {",
      ]);
      expect(text.split("\n").filter((line) => line.startsWith("[L"))).toEqual([
        "[L1 · constant VERSION]",
        "[L2 · function helper (2-4)]",
        "[L5 · export class Rectangle (5-9)]",
        "[L6 · export class Rectangle > method area (6-8)]",
        "[L10 · export function create (10-12)]",
      ]);
      expect(text).not.toMatch(/^[A-Za-z0-9]{4}│  return /m);
      expect(text).not.toMatch(/^[A-Za-z0-9]{4}│\}/m);

      const [first] = anchorRows(text);
      const edited = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: extractHash(first!),
              anchor_to: extractHash(first!),
              text: 'const VERSION = "2.0";',
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(edited.content[0]?.text).toContain("Successfully edited");
    });
  });

  it("renders a row header for a single-symbol outline", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool } = toolsWithOutline([outlineRow("VERSION", "constant", 1)]);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(text).toContain("[L1 · constant VERSION]\n");
      expect(anchorRows(text)).toHaveLength(1);
    });
  });

  it("dedupes symbols that share one declaration line", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool } = toolsWithOutline([
        outlineRow("Rectangle", "class", 5, 9, true),
        outlineRow(
          "T",
          "typeParameter",
          5,
          5,
          false,
          outlineLevel("Rectangle", "class", 5, 9, true),
        ),
        outlineRow("create", "function", 10, 12, true),
      ]);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(anchorRows(text)).toHaveLength(2);
      expect(
        text.split("\n").filter((line) => line.startsWith("[L5 · export class Rectangle")),
      ).toHaveLength(1);
    });
  });

  it("ignores caller windows in outline mode", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(SYMBOLS);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline", windows: [{ offset: 3, limit: 2 }] },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(anchorRows(text)).toHaveLength(SYMBOLS.length);
      expect(text).not.toMatch(/^[A-Za-z0-9]{4}│  return VERSION;/m);
      expect(text).toContain(OUTLINE_IGNORED_WINDOWS_WARNING);
    });
  });

  it("admits a 17-window outline call the capped modes refuse", async () => {
    const validator = Compile(readToolSchema);
    const callerWindows = Array.from({ length: MAX_READ_WINDOWS + 1 }, (_, index) => ({
      offset: index + 1,
      limit: 1,
    }));
    expect(validator.Check({ file: "sample.ts", windows: callerWindows, mode: "outline" })).toBe(
      true,
    );
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(SYMBOLS);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline", windows: callerWindows },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(anchorRows(text)).toHaveLength(SYMBOLS.length);
      expect(text).toContain(OUTLINE_IGNORED_WINDOWS_WARNING);
    });
  });

  it("serves nothing and names the miss when the outline is empty", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool } = toolsWithOutline([]);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(anchorRows(text)).toEqual([]);
      expect(text).toContain("[No symbols found.]");
    });
  });

  it("serves nothing when the provider has no outline seam", async () => {
    await withTempFile("sample.ts", SAMPLE, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(undefined);
      const result = await readTool.execute(
        "r1",
        { file: "sample.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(anchorRows(text)).toEqual([]);
      expect(text).toContain("[No symbols found.]");
    });
  });

  it("serves more declaration lines than the caller-window cap", async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `const A${index + 1} = ${index + 1};`);
    const symbols: OutlineSymbol[] = lines
      .slice(0, 18)
      .map((_, index) => outlineRow(`A${index + 1}`, "constant", index + 1));
    await withTempFile("many.ts", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(symbols);
      const result = await readTool.execute(
        "r1",
        { file: "many.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(anchorRows(text)).toHaveLength(18);
    });
  });
  it("renders symbol-driven headers for re-exports, type aliases, visibility, and chains", async () => {
    const lines = [
      "export {",
      "  a,",
      "  b,",
      '} from "./dep.js";',
      "type RangeBox = { from: number; to: number };",
      "export type PublicBox = RangeBox;",
      "type ToolDef = {",
      "  /** Cancels. */",
      "  cancelArmedPreview(): void;",
      "  /** Runs. */",
      "  run(): void;",
      "};",
      "export function buildToolDef() {",
      "  return {",
      "    async execute() {},",
      "  };",
      "}",
    ];
    const source = `${lines.join("\n")}
`;
    const toolDef = outlineLevel("ToolDef", "typeAlias", 7, 12, false);
    const build = outlineLevel("buildToolDef", "function", 13, 17, true);
    const reexport = outlineLevel("", "re-export", 1, 4, true);
    const golden: OutlineSymbol[] = [
      {
        name: "",
        kind: "re-export",
        line: 1,
        startLine: 1,
        endLine: 4,
        exported: true,
        chain: [reexport],
        nameCount: 2,
      },
      {
        name: "RangeBox",
        kind: "typeAlias",
        line: 5,
        startLine: 5,
        endLine: 5,
        exported: false,
        chain: [outlineLevel("RangeBox", "typeAlias", 5, 5, false)],
      },
      {
        name: "PublicBox",
        kind: "typeAlias",
        line: 6,
        startLine: 6,
        endLine: 6,
        exported: true,
        chain: [outlineLevel("PublicBox", "typeAlias", 6, 6, true)],
      },
      {
        name: "ToolDef",
        kind: "typeAlias",
        line: 7,
        startLine: 7,
        endLine: 12,
        exported: false,
        chain: [toolDef],
      },
      {
        name: "cancelArmedPreview",
        kind: "method",
        line: 9,
        startLine: 8,
        endLine: 9,
        exported: false,
        chain: [toolDef, outlineLevel("cancelArmedPreview", "method", 8, 9, false)],
      },
      {
        name: "run",
        kind: "method",
        line: 11,
        startLine: 10,
        endLine: 11,
        exported: false,
        chain: [toolDef, outlineLevel("run", "method", 10, 11, false)],
      },
      {
        name: "buildToolDef",
        kind: "function",
        line: 13,
        startLine: 13,
        endLine: 17,
        exported: true,
        chain: [build],
      },
      {
        name: "execute",
        kind: "method",
        line: 15,
        startLine: 15,
        endLine: 15,
        exported: false,
        chain: [build, outlineLevel("execute", "method", 15, 15, false)],
      },
    ];
    await withTempFile("golden.ts", source, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(golden);
      const result = await readTool.execute(
        "r1",
        { file: "golden.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(text.split("\n")[0]).toBe("[golden.ts (outline, 17 lines)]");
      expect(text.split("\n").filter((line) => line.startsWith("[L"))).toEqual([
        "[L1 · export re-export (1-4; 2 names)]",
        "[L5 · type RangeBox]",
        "[L6 · export type PublicBox]",
        "[L7 · type ToolDef (7-12)]",
        "[L9 · type ToolDef > method cancelArmedPreview (8-9)]",
        "[L11 · type ToolDef > method run (10-11)]",
        "[L13 · export function buildToolDef (13-17)]",
        "[L15 · export function buildToolDef > method execute]",
      ]);
      expect(anchorRows(text)).toHaveLength(8);
      expect(
        text.split("\n").map((line) => {
          const separator = line.indexOf("│");
          return separator === -1 ? line : line.slice(separator + 1);
        }),
      ).toEqual([
        "[golden.ts (outline, 17 lines)]",
        "[L1 · export re-export (1-4; 2 names)]",
        "export {",
        "",
        "[… 3 lines folded]",
        "",
        "[L5 · type RangeBox]",
        "type RangeBox = { from: number; to: number };",
        "",
        "[L6 · export type PublicBox]",
        "export type PublicBox = RangeBox;",
        "",
        "[L7 · type ToolDef (7-12)]",
        "type ToolDef = {",
        "",
        "[L9 · type ToolDef > method cancelArmedPreview (8-9)]",
        "  cancelArmedPreview(): void;",
        "",
        "[L11 · type ToolDef > method run (10-11)]",
        "  run(): void;",
        "",
        "[L13 · export function buildToolDef (13-17)]",
        "export function buildToolDef() {",
        "",
        "[L15 · export function buildToolDef > method execute]",
        "    async execute() {},",
      ]);
    });
  });
  it("keeps the row header when a single-symbol outline line is oversized", async () => {
    const content = "x".repeat(60 * 1024);
    await withTempFile("huge.ts", content, async ({ cwd }) => {
      const { readTool } = toolsWithOutline([outlineRow("BIG", "constant", 1)]);
      const result = await readTool.execute(
        "r1",
        { file: "huge.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      expect(text.split("\n")[0]).toMatch(/^\[huge\.ts \(outline, /);
      expect(text).toContain("[L1 · constant BIG]\n");
      expect(text).toContain("[Line 1: ");
    });
  });
  it("marks non-trivial fold gaps and skips adjacent or single-line gaps", async () => {
    const lines = [
      "const A = 1;",
      "// gap",
      "// gap",
      "const B = 2;",
      "const C = 3;",
      "// gap",
      "const D = 4;",
    ];
    const symbols = [
      outlineRow("A", "constant", 1),
      outlineRow("B", "constant", 4),
      outlineRow("C", "constant", 5),
      outlineRow("D", "constant", 7),
    ];
    await withTempFile("gaps.ts", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(symbols);
      const result = await readTool.execute(
        "r1",
        { file: "gaps.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const textLines = getText(result).split("\n");
      expect(textLines.filter((line) => line.startsWith("[…"))).toEqual(["[… 2 lines folded]"]);
      const markerIndex = textLines.indexOf("[… 2 lines folded]");
      const l4Index = textLines.findIndex((line) => line.startsWith("[L4 ·"));
      const l5Index = textLines.findIndex((line) => line.startsWith("[L5 ·"));
      const l7Index = textLines.findIndex((line) => line.startsWith("[L7 ·"));
      expect(markerIndex).toBeGreaterThan(0);
      expect(markerIndex).toBeLessThan(l4Index);
      expect(textLines.slice(l4Index, l5Index).some((line) => line.startsWith("[…"))).toBe(false);
      expect(textLines.slice(l5Index, l7Index).some((line) => line.startsWith("[…"))).toBe(false);
    });
  });
  it("derives fold markers from served rows when an outline row is omitted", async () => {
    const lines = [
      "const A = 1;",
      "// gap",
      `const B = "${"x".repeat(60 * 1024)}";`,
      "// gap",
      "const C = 3;",
    ];
    const symbols = [
      outlineRow("A", "constant", 1),
      outlineRow("B", "constant", 3),
      outlineRow("C", "constant", 5),
    ];
    await withTempFile("trunc.ts", `${lines.join("\n")}\n`, async ({ cwd }) => {
      const { readTool } = toolsWithOutline(symbols);
      const result = await readTool.execute(
        "r1",
        { file: "trunc.ts", mode: "outline" },
        undefined,
        undefined,
        ctxFor(cwd),
      );
      const text = getText(result);
      const served = anchorRows(text).map((row) => row.slice(row.indexOf("│") + 1));
      expect(served).toEqual(["const A = 1;", "const C = 3;"]);
      expect(text).toContain("[Line 3: ");
      const textLines = text.split("\n");
      expect(textLines.filter((line) => line.startsWith("[…"))).toEqual(["[… 3 lines folded]"]);
      const markerIndex = textLines.indexOf("[… 3 lines folded]");
      const l5Index = textLines.findIndex((line) => line.startsWith("[L5 ·"));
      expect(markerIndex).toBeGreaterThan(0);
      expect(markerIndex).toBeLessThan(l5Index);
    });
  });
});
