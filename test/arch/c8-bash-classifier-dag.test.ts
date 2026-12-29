import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function srcFiles(dir = "src"): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

function read(p: string): string {
  return readFileSync(p, "utf-8");
}

function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

describe("C8: bash classifier DAG and shared bash seams", () => {
  it("decide imports the segment leaf only; no classifier<->decide cycle", () => {
    const decide = read("src/bash-conversion/decide.ts");
    const decideSpecifiers = [...decide.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
    expect(decideSpecifiers).not.toContain("../bash-classifier.js");
    expect(decideSpecifiers).toContain("./segment.js");
    const classifier = read("src/bash-classifier.ts");
    expect(classifier).toContain("./bash-conversion/decide.js");
    expect(classifier).toContain("./bash-conversion/segment.js");
  });

  it("the segment leaf is pure: no fs access and no back-imports", () => {
    const leaf = read("src/bash-conversion/segment.ts");
    const specifiers = [...leaf.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
    expect(specifiers).toEqual(["unbash", "../constants.js", "../utils.js"]);
  });

  it("BashClass is defined once with the closed DeclineReason vocabulary", () => {
    const files = srcFiles();
    const definitions = files.filter((f) => read(f).includes("export type BashClass"));
    expect(definitions).toEqual(["src/bash-conversion/segment.ts"]);
    const leaf = read("src/bash-conversion/segment.ts");
    expect(leaf).toContain('{ kind: "passThrough"; reason: DeclineReason }');
    for (const f of files) {
      expect(read(f), f).not.toContain('{ kind: "passThrough"; reason: string }');
    }
  });

  it("no dynamic bash-classifier import and no duplicate slice algebra", () => {
    for (const f of ["src/lifecycle-hooks/bash.ts", "src/lifecycle-hooks/bash-view.ts"]) {
      expect(read(f), f).not.toContain('await import("../bash-classifier.js")');
    }
    for (const f of srcFiles()) {
      expect(read(f), f).not.toContain("applySliceToServedRows");
    }
  });

  it("one text-target pipeline in bash-target.ts serves view and search", () => {
    const target = read("src/lifecycle-hooks/bash-target.ts");
    expect(countOccurrences(target, "deps.loadFileKindAndText(")).toBe(1);
    expect(countOccurrences(target, "export async function loadTextTarget(")).toBe(1);
    expect(target).not.toContain("resolveSegmentFile");
    for (const f of ["src/lifecycle-hooks/bash-view.ts", "src/lifecycle-hooks/bash-search.ts"]) {
      expect(read(f), f).not.toContain("loadFileKindAndText");
      expect(read(f), f).toContain("loadTextTarget(");
    }
  });

  it("one commitBashServe epilogue and one padStart(6) formatter are shared", () => {
    const files = srcFiles();
    const definitions = files.filter((f) =>
      read(f).includes("export async function commitBashServe("),
    );
    expect(definitions).toEqual(["src/lifecycle-hooks/bash-serve.ts"]);
    for (const f of [
      "src/lifecycle-hooks/bash-view.ts",
      "src/lifecycle-hooks/bash-multiview.ts",
      "src/lifecycle-hooks/bash-search.ts",
    ]) {
      expect(read(f), f).toContain("commitBashServe(");
    }
    const padded = files.filter((f) => read(f).includes("padStart(6)"));
    expect(padded).toEqual(["src/lifecycle-hooks/bash-parse.ts"]);
  });

  it("the banner module lives with its only consumers under lifecycle-hooks/", () => {
    expect(existsSync("src/bash-view-banner.ts")).toBe(false);
    expect(existsSync("src/lifecycle-hooks/bash-view-banner.ts")).toBe(true);
  });
});
