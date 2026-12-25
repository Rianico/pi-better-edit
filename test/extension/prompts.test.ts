/**
 * The shipped prompt surfaces, pinned as served: the read/edit tool prompts, the
 * `prompts/edit-guidelines.md` artifact, and the payload-contract constants behind them.
 *
 * These assertions read the RAW shipped file, never the exported constant: `loadGuide` answers a
 * bundle path with the constant itself, so a comparison through it is the constant against itself and
 * can never fail. The `literal` flag is evidence-gated (ADR-0021 decision 6) — taught only by the
 * `[E_SUSPICIOUS_TEXT]` refusal — so no shipped prompt may name it.
 */
import { readFileSync, readdirSync, existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { loadGuide, loadP } from "../../src/prompts";
import { regRead } from "../../src/read";
import { makeFakePiRegistry } from "../support/fixtures";
import {
  EDIT_DESCRIPTION,
  EDIT_SNIPPET,
  EDIT_GUIDELINES,
  editModeSchema,
  editItemSchema,
} from "../../src/payload-contract";
import { buildToolDef } from "../../src/edit";
import { HASH_LEN } from "../../src/hashline/alphabet.js";

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const editPrompt = readFileSync(new URL("../../prompts/edit.md", import.meta.url), "utf-8");

const editSnippet = readFileSync(
  new URL("../../prompts/edit-snippet.md", import.meta.url),
  "utf-8",
);

describe("prompts/edit.md (model-facing contract)", () => {
  it("declares the tool purpose", () => {
    expect(editPrompt).toMatch(/Edit line ranges in a text file.*HASH│content/);
  });

  it("is single-sourced from payload-contract EDIT_DESCRIPTION", () => {
    expect(editPrompt.trim()).toBe(EDIT_DESCRIPTION);
    expect(loadP("../prompts/edit.md").trim()).toBe(EDIT_DESCRIPTION);
  });
});

describe("prompts/edit-snippet.md (single source)", () => {
  it("is single-sourced from payload-contract EDIT_SNIPPET", () => {
    expect(editSnippet.trim()).toBe(EDIT_SNIPPET);
    expect(loadP("../prompts/edit-snippet.md").trim()).toBe(EDIT_SNIPPET);
  });

  it("snippet and description come from payload-contract constants", () => {
    const canonicalDesc =
      '{ "file": file, "edits": [{ "anchor_from": a, "anchor_to": b, "at": placement, "text": text }, ...] }';
    expect(editPrompt).toContain(canonicalDesc);
    expect(editSnippet).toContain("HASH│content");
    const tool = buildToolDef();
    expect(tool.description).toBe(EDIT_DESCRIPTION);
    expect(tool.promptSnippet).toBe(EDIT_SNIPPET);
    expect(tool.description).toContain(canonicalDesc);
  });
});

const readPrompt = readFileSync(new URL("../../prompts/read.md", import.meta.url), "utf-8");

describe("prompts/read.md (model-facing contract)", () => {
  it("declares the HASH|content output format", () => {
    expect(readPrompt).toMatch(/HASH│content/);
    expect(readPrompt).toContain(`${HASH_LEN}-char`);
  });

  it("documents window support", () => {
    expect(readPrompt).toContain("`windows`");
    expect(readPrompt).toContain("{ offset, limit }");
  });

  it("documents file-kind handling", () => {
    expect(readPrompt).toMatch(/Images/);
    expect(readPrompt).toMatch(/binary/);
    expect(readPrompt).toMatch(/directory/);
  });

  it("documents the verbatim mode", () => {
    expect(readPrompt).toContain('mode: "verbatim"');
  });

  it("documents the outline mode", () => {
    expect(readPrompt).toContain('mode: "outline"');
  });
});

describe("prompt guidelines", () => {
  it("edit-guidelines.md loads without template variables", () => {
    const content = readFileSync(
      new URL("../../prompts/edit-guidelines.md", import.meta.url),
      "utf-8",
    );
    expect(content).toContain("anchor_from");
    expect(content).toContain("anchor_to");
    expect(content).not.toContain("hash_bounds");
    expect(content).not.toContain("new_content");
    expect(content).not.toContain("{{");
  });

  it("edit-guidelines.md is single-sourced from payload-contract", () => {
    const raw = readFileSync(new URL("../../prompts/edit-guidelines.md", import.meta.url), "utf-8");
    const fileLines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- "))
      .map((line) => line.slice(2));
    expect(fileLines).toEqual(EDIT_GUIDELINES);
    const tool = buildToolDef();
    expect(tool.promptGuidelines).toEqual(fileLines);
  });

  it("loadGuide returns an array of guidelines", () => {
    const guidelines = loadGuide("../prompts/edit-guidelines.md");
    expect(Array.isArray(guidelines)).toBe(true);
    expect(guidelines.length).toBeGreaterThan(0);
  });

  it("read-guidelines.md loads the lean 2-bullet guidelines without template variables", () => {
    const content = readFileSync(
      new URL("../../prompts/read-guidelines.md", import.meta.url),
      "utf-8",
    );
    expect(content.trim()).not.toBe("");
    expect(content).not.toContain("{{");
  });

  it("undo-last-edit-guidelines.md loads without template variables", () => {
    const content = readFileSync(
      new URL("../../prompts/undo-last-edit-guidelines.md", import.meta.url),
      "utf-8",
    );
    expect(content).not.toContain("{{");
  });
});

describe("read tool guidelines", () => {
  it("registers the lean 2-bullet read tool guidelines", () => {
    const { pi, getTool } = makeFakePiRegistry();
    regRead(pi);
    const tool = getTool("read");
    const guidelines = tool.promptGuidelines as string[];
    expect(guidelines).toEqual([
      'read: use `mode: "verbatim"` for read-only files you will not edit (docs, config, `README`, `SKILL.md`).',
      'read: on code files over ~200 lines, start with `mode: "outline"`. Edit a declaration line directly from its anchor; otherwise fetch only the target body via `{ offset, limit }` (always pass an explicit `limit`: one span under 150 lines, or a 60-line window inside larger functions).',
    ]);
  });
});

describe("prompt file packaging", () => {
  it("every loadP/loadGuide reference resolves to a prompt file shipped in the package", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
    ) as { files: string[] };
    expect(pkg.files).toContain("prompts");
    expect(pkg.files).toContain("src");

    const srcDir = fileURLToPath(new URL("../../src", import.meta.url));
    let refs = 0;
    for (const file of collectTsFiles(srcDir)) {
      const content = readFileSync(file, "utf-8");
      for (const match of content.matchAll(/load(?:P|Guide)\("((?:\.\.\/)+prompts\/[^"]+)"\)/g)) {
        refs++;
        const promptPath = match[1]!;
        expect(existsSync(resolve(dirname(file), promptPath))).toBe(true);
      }
    }
    expect(refs).toBeGreaterThan(0);
  });
});

describe("payload-contract prompt generation", () => {
  it("generates prompts from single source with no drift", () => {
    expect(readFileSync(new URL("../../prompts/edit.md", import.meta.url), "utf-8").trim()).toBe(
      EDIT_DESCRIPTION,
    );
    expect(
      readFileSync(new URL("../../prompts/edit-snippet.md", import.meta.url), "utf-8").trim(),
    ).toBe(EDIT_SNIPPET);
    expect(loadGuide("../prompts/edit-guidelines.md")).toEqual(EDIT_GUIDELINES);
  });
});

describe("anchor file binding (#145)", () => {
  it("EDIT_DESCRIPTION scopes anchors to served rows for this file", () => {
    expect(EDIT_DESCRIPTION).toContain("for this file");
  });

  it("prompts/edit.md carries the byte-equal binding clause", () => {
    expect(editPrompt).toContain("for this file");
  });
});

describe("schema descriptions keep evidence-gated mode and producer-only range (#432)", () => {
  it("declares the edit mode enum without refusal or remedy prose", () => {
    const description = (editModeSchema as unknown as { description?: string }).description ?? "";
    expect(description).toContain('"general"');
    expect(description).toContain('"literal"');
    expect(description).not.toMatch(/refus|declar|remedy|verbatim|suspicious|intended|content/i);
  });

  it("describes edit[].range as internal producer metadata to omit", () => {
    const range = (
      editItemSchema as unknown as { properties: { range?: { description?: string } } }
    ).properties.range;
    expect(range?.description).toBe("Internal; omit.");
  });
});

describe("prompts carry no literal-declaration prose (ADR-0021 section 6)", () => {
  const namesLiteralDeclaration = (text: string): boolean => /\bliteral\b/i.test(text);

  it("keeps every shipped prompt file free of the flag", () => {
    const promptsDir = fileURLToPath(new URL("../../prompts", import.meta.url));
    const offenders = readdirSync(promptsDir)
      .filter((name) => name.endsWith(".md"))
      .filter((name) => namesLiteralDeclaration(readFileSync(join(promptsDir, name), "utf-8")));
    expect(offenders).toEqual([]);
  });

  it("detects the flag when a prompt names it (positive control)", () => {
    expect(namesLiteralDeclaration('mode: "literal" writes the line verbatim')).toBe(true);
    expect(namesLiteralDeclaration("join lines with a backslash-n and use an empty string")).toBe(
      false,
    );
  });
});

describe("undo_last_edit prompt surfaces (ADR-0021 session scope)", () => {
  const description = readFileSync(
    new URL("../../prompts/undo-last-edit.md", import.meta.url),
    "utf-8",
  );
  const snippet = readFileSync(
    new URL("../../prompts/undo-last-edit-snippet.md", import.meta.url),
    "utf-8",
  );
  const guidelinesRaw = readFileSync(
    new URL("../../prompts/undo-last-edit-guidelines.md", import.meta.url),
    "utf-8",
  );

  it("serves the file as source: the loader returns the shipped description and snippet", () => {
    expect(loadP("../prompts/undo-last-edit.md")).toBe(description.trim());
    expect(loadP("../prompts/undo-last-edit-snippet.md")).toBe(snippet.trim());
  });

  it("scopes the description to the caller's session and states the conflict once", () => {
    expect(description).toContain("Undo your session's last `edit` to `path`");
    expect(description).toContain("E_UNDO_STALE");
  });

  it("names the owner and the parameter in the snippet that stands alone", () => {
    expect(snippet.trim()).toBe("Undo your last edit to `path`");
  });

  it("keeps undo-last-edit-guidelines.md pruned", () => {
    const guidelines = loadGuide("../prompts/undo-last-edit-guidelines.md");
    expect(guidelines).toEqual([]);
  });

  it("never drops the owner from the scope phrase on any surface", () => {
    for (const text of [description, snippet, guidelinesRaw]) {
      expect(text).not.toContain("the last edit on the file");
    }
  });
});
