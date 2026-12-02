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
import { EDIT_DESCRIPTION, EDIT_SNIPPET, EDIT_GUIDELINES } from "../../src/payload-contract";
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
    expect(editPrompt).toMatch(/Edit a range of lines in a text file.*HASH anchors/);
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

  it("snippet and description share canonical payload shape (single source)", () => {
    const canonicalDesc =
      '{ "file": file, "edits": [{ "anchor_from": a, "anchor_to": b, "text": text }, ...] }';
    const canonicalSnippet = '{"file":file,"edits":[{"anchor_from":a,"anchor_to":b,"text":text}]}';
    expect(editPrompt).toContain(canonicalDesc);
    expect(editSnippet).toContain(canonicalSnippet);
    const tool = buildToolDef();
    expect(tool.description).toBe(EDIT_DESCRIPTION);
    expect(tool.promptSnippet).toBe(EDIT_SNIPPET);
    expect(tool.promptSnippet).toContain(canonicalSnippet);
    expect(tool.description).toContain(canonicalDesc);
  });
});

const readPrompt = readFileSync(new URL("../../prompts/read.md", import.meta.url), "utf-8");

describe("prompts/read.md (model-facing contract)", () => {
  it("declares the HASH|content output format", () => {
    expect(readPrompt).toMatch(/HASH│content/);
    expect(readPrompt).toContain(`${HASH_LEN}-char`);
  });

  it("specifies the alphanumeric hash alphabet", () => {
    expect(readPrompt).toContain(`${HASH_LEN}-char`);
    expect(readPrompt).toContain("alphanumeric");
  });

  it("documents pagination support", () => {
    expect(readPrompt).toContain(
      "continue from the next unshown line with `windows: [{ offset, limit }]`",
    );
    expect(readPrompt).toContain("`windows`");
  });

  it("documents file-kind handling", () => {
    expect(readPrompt).toMatch(/PNG\/JPG/);
    expect(readPrompt).toMatch(/image attachment/);
    expect(readPrompt).toMatch(/Binary/);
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
    expect(content).toContain("text_ref");
    expect(content).toContain("fresh anchors");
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

  it("the reject-and-serve guideline states the rowless changed-buffer exception", () => {
    const raw = readFileSync(new URL("../../prompts/edit-guidelines.md", import.meta.url), "utf-8");
    expect(raw).toContain("serves no rows and names the current-file lines");
    expect(
      EDIT_GUIDELINES.some((g) => g.includes("serves no rows and names the current-file lines")),
    ).toBe(true);
  });

  it("the batch guideline states the pre-rename guarantee, not a whole-call atomicity the cut cannot honor (04b-rem P3-4)", () => {
    const raw = readFileSync(new URL("../../prompts/edit-guidelines.md", import.meta.url), "utf-8");
    expect(raw).not.toContain("the call is atomic (any failure writes nothing)");
    expect(raw).toContain("every edit validates BEFORE the first rename");
    expect(raw).toContain(
      "A rollback restores the captured bytes, and one that fails is repaired on the next run",
    );
  });

  it("loadGuide returns an array of guidelines", () => {
    const guidelines = loadGuide("../prompts/edit-guidelines.md");
    expect(Array.isArray(guidelines)).toBe(true);
    expect(guidelines.length).toBeGreaterThan(0);
  });

  it("read-guidelines.md frames reading as on-demand recovery, not a per-edit ritual", () => {
    const content = readFileSync(
      new URL("../../prompts/read-guidelines.md", import.meta.url),
      "utf-8",
    );
    expect(content).toContain("never served");
    expect(content).toContain("auto-read diff");
    expect(content).not.toContain("re-read");
    expect(content).not.toContain("call again after any edit");
    expect(content).not.toContain("call before `edit`");
    expect(content).not.toContain("{{AUTO_READ_NOTE}}");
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
  it("always frames reading as on-demand recovery for never-served information", () => {
    const { pi, getTool } = makeFakePiRegistry();
    regRead(pi);
    const tool = getTool("read");
    const guidelines = tool.promptGuidelines as string[];
    expect(guidelines.some((g) => g.includes("never served"))).toBe(true);
    expect(guidelines.some((g) => g.includes("re-read"))).toBe(false);
    expect(guidelines.some((g) => g.includes("call before `edit`"))).toBe(false);
  });

  it("documents image-attachment return for multimodal models (PR #52)", () => {
    const { pi, getTool } = makeFakePiRegistry();
    regRead(pi);
    const tool = getTool("read");
    const guidelines = tool.promptGuidelines as string[];
    expect(guidelines.some((g) => g.includes("image attachment"))).toBe(true);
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
  it("EDIT_DESCRIPTION scopes anchors to the serving file via lease", () => {
    expect(EDIT_DESCRIPTION).toContain("lease");
    expect(EDIT_DESCRIPTION).toContain("this file's served");
  });

  it("prompts/edit.md carries the byte-equal binding clause", () => {
    expect(editPrompt).toContain("lease");
    expect(editPrompt).toContain("this file's served");
  });

  it("EDIT_GUIDELINES refuses anchors copied from another file", () => {
    expect(EDIT_GUIDELINES.some((guideline) => guideline.includes("lease"))).toBe(true);
    expect(EDIT_GUIDELINES.some((guideline) => guideline.includes("another file"))).toBe(true);
  });

  it("prompts/edit-guidelines.md mirrors the binding bullet", () => {
    const fileGuidelines = loadGuide("../prompts/edit-guidelines.md");
    expect(fileGuidelines.some((guideline) => guideline.includes("lease"))).toBe(true);
  });

  it("prompts/read.md declares file-scoped hashes", () => {
    expect(readPrompt).toContain("file-scoped");
  });
});

describe("EDIT_DESCRIPTION null rule (ticket-75)", () => {
  it("scopes the absent rule to optional fields, the nested reference file included", () => {
    expect(EDIT_DESCRIPTION).toContain("null optional field");
    expect(EDIT_DESCRIPTION).toContain("reads as absent");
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

  it("scopes the description to the caller's own edit and states the conflict once", () => {
    expect(description).toContain("Undo your last edit to the file at `path`");
    expect(description).toContain("Each session has its own undo entry");
    expect(description).toContain("E_UNDO_STALE");
    expect(description).toContain("nothing is written");
    expect(description).toContain("The entry is kept");
  });

  it("names the owner and the parameter in the snippet that stands alone", () => {
    expect(snippet.trim()).toBe("Undo your last edit to `path`");
  });

  it("carries the scope, the kept entry, the no-retry rule and the write owner in the served guidelines", () => {
    const guidelines = loadGuide("../prompts/undo-last-edit-guidelines.md");
    expect(guidelines).toHaveLength(5);
    expect(guidelines.some((line) => line.includes("foreign `cut`"))).toBe(true);
    expect(
      guidelines.some((line) => line.includes("A byte-identical rewrite is not a change")),
    ).toBe(true);
    expect(guidelines.some((line) => line.includes("leaves your entry in place"))).toBe(true);
    expect(guidelines.some((line) => line.includes("Its scope is one session"))).toBe(true);
    expect(guidelines.some((line) => line.includes("your entry is kept"))).toBe(true);
    expect(
      guidelines.some((line) => line.includes("Do not retry the same undo after a read")),
    ).toBe(true);
    expect(guidelines.some((line) => line.includes("clears your entry"))).toBe(true);
  });

  it("never drops the owner from the scope phrase on any surface", () => {
    for (const text of [description, snippet, guidelinesRaw]) {
      expect(text).not.toContain("the last edit on the file");
    }
  });
});
