/**
 * The provider contract seam — one declaration site, and no provider reaches the decision module.
 *
 * WHY a guard: the providers outlive the expansion decision layer. A provider that imports the
 * contract from the decision module compiles today and breaks the day that module is deleted, so
 * the direction of the import is the invariant worth pinning. The second case refutes a planted
 * violation: re-declaring a contract shape in the decision module passes every behaviour test.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { providerSourceFor } from "../../src/read-expansion/read-provider";

const EXPANSION_DIR = join("src", "read-expansion");
const CONTRACT_FILE = join(EXPANSION_DIR, "provider-contract.ts");

const PROVIDER_MODULES = [
  "ast-provider.ts",
  "ast-span.ts",
  "bash-provider.ts",
  "markdown-provider.ts",
  "paragraph-provider.ts",
  "read-provider.ts",
];

const CONTRACT_DECLARATIONS = [
  "export interface SpanProvider",
  "export interface SpanDecline",
  "export interface LineRange",
  "export type OutlineKind",
  "export interface OutlineChainLevel",
  "export interface OutlineSymbol",
  "export interface OutlineCapableProvider",
];

/**
 * A whole import/export statement naming an outline type and its `ast-provider` source. The type
 * names precede `from`, so the pattern anchors on the statement shape, not on trailing text.
 */
const OUTLINE_TYPE_FROM_AST_PROVIDER =
  /(?:import|export)\s+(?:type\s+)?\{[^}]*(?:OutlineKind|OutlineChainLevel|OutlineSymbol)[^}]*\}\s*from\s*"\.\/ast-provider\.js"/;

/** An outline type re-exported onward from the contract, which would re-own it in this module. */
const OUTLINE_TYPE_REEXPORT_FROM_CONTRACT =
  /\bexport\s+(?:type\s+)?\{[^}]*(?:OutlineKind|OutlineChainLevel|OutlineSymbol)[^}]*\}\s*from\s*"[^"]*provider-contract\.js"/;

/** Every module that consumes outline types: the providers plus the plan and row-header seams. */
const OUTLINE_CONSUMER_FILES = [
  ...PROVIDER_MODULES.map((name) => join(EXPANSION_DIR, name)),
  join(EXPANSION_DIR, "outline-row-header.ts"),
  join("src", "read-plan.ts"),
];
describe("provider contract seam", () => {
  it("declares every provider interface in the contract module", () => {
    const source = readFileSync(CONTRACT_FILE, "utf-8");
    for (const declaration of CONTRACT_DECLARATIONS) {
      expect(source, `provider-contract.ts is missing "${declaration}"`).toContain(declaration);
    }
    expect(source).toMatch(/^\s*export type SpanWindow = OffsetWindow;\s*$/m);
  });

  it("keeps every provider's contract import pointed at the contract module", () => {
    for (const name of PROVIDER_MODULES) {
      const source = readFileSync(join(EXPANSION_DIR, name), "utf-8");
      expect(source, `${name} imports the contract from the decision module`).not.toContain(
        'from "./span-expansion.js"',
      );
    }
  });

  it("keeps the retired decision module deleted", () => {
    expect(existsSync(join(EXPANSION_DIR, "span-expansion.ts"))).toBe(false);
  });

  it("keeps provider-answer details internal", () => {
    const source = readFileSync(CONTRACT_FILE, "utf-8");
    expect(source).not.toMatch(
      /\bexport\s+(interface|type|class)\s+(EnclosingSpan|AnchorWindow)\b/,
    );
    expect(source).not.toMatch(/\bexport\s+(?:type\s+)?\{[^}]*(EnclosingSpan|AnchorWindow)\b/);
  });

  it("owns outline types in the contract, not in a provider", () => {
    expect(
      OUTLINE_TYPE_FROM_AST_PROVIDER.test(
        'import type { OutlineSymbol } from "./ast-provider.js";',
      ),
    ).toBe(true);
    expect(
      OUTLINE_TYPE_FROM_AST_PROVIDER.test(
        'import type {\n  OutlineKind,\n  OutlineSymbol,\n} from "./ast-provider.js";',
      ),
    ).toBe(true);
    expect(
      OUTLINE_TYPE_FROM_AST_PROVIDER.test(
        'import type { OutlineSymbol } from "./provider-contract.js";',
      ),
    ).toBe(false);
    expect(
      OUTLINE_TYPE_REEXPORT_FROM_CONTRACT.test(
        'export type { OutlineSymbol } from "./provider-contract.js";',
      ),
    ).toBe(true);
    expect(
      OUTLINE_TYPE_REEXPORT_FROM_CONTRACT.test(
        'import type { OutlineSymbol } from "./provider-contract.js";',
      ),
    ).toBe(false);
    for (const path of OUTLINE_CONSUMER_FILES) {
      const source = readFileSync(path, "utf-8");
      expect(source, `${path} re-declares an outline type`).not.toMatch(
        /\bexport\s+(?:interface|type)\s+(?:OutlineKind|OutlineChainLevel|OutlineSymbol|OutlineCapableProvider|AstSpanProvider|MarkdownSpanProvider)\b/,
      );
      expect(source, `${path} imports outline types from ast-provider`).not.toMatch(
        OUTLINE_TYPE_FROM_AST_PROVIDER,
      );
      expect(source, `${path} re-exports outline types from the contract`).not.toMatch(
        OUTLINE_TYPE_REEXPORT_FROM_CONTRACT,
      );
    }
    const readSource = readFileSync("src/read.ts", "utf-8");
    expect(readSource).not.toMatch(/as\s*\n?\s*\|?\s*\{[^}]*outline\?:/);
    expect(readSource).not.toContain('from "./read-expansion/ast-provider.js"');
  });

  it("keeps the retained qualified-name wrapper deleted", () => {
    expect(existsSync(join(EXPANSION_DIR, "qualified-names.ts"))).toBe(false);
    expect(readFileSync(join(EXPANSION_DIR, "read-provider.ts"), "utf-8")).not.toContain(
      "qualified",
    );
  });

  it("narrows SpanWindow to the offset window in every provider", () => {
    for (const name of [
      "ast-provider.ts",
      "markdown-provider.ts",
      "paragraph-provider.ts",
      "bash-provider.ts",
    ]) {
      const source = readFileSync(join(EXPANSION_DIR, name), "utf-8");
      expect(source, `${name} still guards the dead anchor branch`).not.toContain(
        '"offset" in window',
      );
      expect(source, `${name} does not fail closed on malformed windows`).toContain(
        "isOffsetWindow(window)",
      );
    }
    expect(readFileSync(CONTRACT_FILE, "utf-8")).not.toMatch(/\binterface AnchorWindow\b/);
  });

  it("defines the path-dispatch ladder once in read-provider", () => {
    const source = readFileSync(join(EXPANSION_DIR, "read-provider.ts"), "utf-8");
    const ladderStart = source.indexOf("const PROVIDER_LADDER");
    const ladderEnd = source.indexOf("function routeFor", ladderStart);
    expect(ladderStart, "PROVIDER_LADDER region is missing").toBeGreaterThanOrEqual(0);
    expect(ladderEnd, "routeFor does not follow PROVIDER_LADDER").toBeGreaterThan(ladderStart);
    const ladder = source.slice(ladderStart, ladderEnd);
    for (const predicate of [
      "isMarkdownPath",
      "isDataPath",
      "isPlainTextPath",
      "isShellPath",
      "grammarLanguageForFile",
    ]) {
      const occurrences = ladder.split(predicate).length - 1;
      expect(occurrences, `${predicate} appears ${occurrences} times in the ladder`).toBe(1);
    }
    expect(providerSourceFor("guide.md"), "markdown routes to md").toBe("md");
    expect(providerSourceFor("notes.markdown"), "markdown routes to md").toBe("md");
    expect(providerSourceFor("rows.csv"), "data routes nowhere").toBeUndefined();
    expect(providerSourceFor("note.txt"), "plain text routes to text").toBe("text");
    expect(providerSourceFor("note.text"), "plain text routes to text").toBe("text");
    expect(providerSourceFor("run.sh"), "shell routes to ast").toBe("ast");
    expect(providerSourceFor("run.bash"), "shell routes to ast").toBe("ast");
    expect(providerSourceFor("app.ts"), "grammar file routes to ast").toBe("ast");
    expect(providerSourceFor("app.tsx"), "grammar file routes to ast").toBe("ast");
    expect(providerSourceFor("data.weirdq"), "unknown extension routes nowhere").toBeUndefined();
  });
});
