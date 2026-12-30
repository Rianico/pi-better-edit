import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Candidate-3 structural pins: single-file and correlated undo share ONE internal restore
 * flow in `edit-undo.ts`, ending validation + `bom + restoreEndings(...)` serialization has
 * one definition shared by `edit-undo.ts` and `cut-repair.ts`, and no import statements sit
 * below the top import block. Behavioural contracts (ADR-0019 byte-exact correlated revert,
 * ADR-0021 session-scoped CAS, the correlated `E_UNKNOWN` envelope) are pinned by their own
 * suites; this file only pins the sharing.
 */
const EDIT_UNDO = "src/edit-undo.ts";
const CUT_REPAIR = "src/cut-repair.ts";
const EDIT_DIFF = "src/edit-diff.ts";

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(path, out);
    else if (entry.isFile() && path.endsWith(".ts")) out.push(path);
  }
  return out;
}

describe("undo restore sharing (candidate 3)", () => {
  it("edit-undo.ts has imports only in its top block", () => {
    const lines = readFileSync(EDIT_UNDO, "utf-8").split("\n");
    const importLines = lines
      .map((line, index) => (/^import\b/.test(line) ? index : -1))
      .filter((index) => index >= 0);
    const firstDecl = lines.findIndex((line) =>
      /^(export|async function|function|const|let|interface|type|class)\b/.test(line),
    );
    expect(firstDecl).toBeGreaterThan(0);
    expect(importLines.length).toBeGreaterThan(0);
    for (const index of importLines) {
      expect(index, `import at line ${index + 1} is below the top block`).toBeLessThan(firstDecl);
    }
  });

  it("single-file and correlated undo both call the one shared restore flow", () => {
    const source = readFileSync(EDIT_UNDO, "utf-8");
    const definitions = source.match(/async function restoreUndoMembers\(/g) ?? [];
    expect(definitions).toHaveLength(1);
    expect(source.match(/restoreUndoMembers\(/g) ?? []).toHaveLength(3);
  });

  it("ending validation + bom/restoreEndings serialization is defined once, in edit-diff", () => {
    const offenders = tsFiles("src").filter((file) =>
      readFileSync(file, "utf-8").includes("function serializeWithEnding"),
    );
    expect(offenders).toEqual([EDIT_DIFF]);
    expect(readFileSync(EDIT_UNDO, "utf-8")).toContain("serializeWithEnding");
    expect(readFileSync(EDIT_UNDO, "utf-8")).toContain("knownLineEnding");
    expect(readFileSync(CUT_REPAIR, "utf-8")).toContain("serializeWithEnding");
    expect(readFileSync(CUT_REPAIR, "utf-8")).not.toContain("VALID_ENDINGS");
    expect(readFileSync(EDIT_UNDO, "utf-8")).not.toContain("function knownEnding");
  });
});
