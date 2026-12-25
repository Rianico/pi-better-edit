import { describe, expect, it } from "vitest";
import { loadGuide, loadP } from "../../src/prompts";

describe("read prompts serve mode: verbatim", () => {
  it("loads the lean read.md description with the mode choice", () => {
    const description = loadP("../prompts/read.md");
    expect(description).toContain('mode: "verbatim"');
    expect(description).toContain('mode: "outline"');
    expect(description).toContain("HASH│content");
    expect(description).not.toContain("{{");
    expect(description).not.toContain("shares the 238,328-line");
  });

  it("loads the lean 2-bullet read-guidelines.md", () => {
    const guidelines = loadGuide("../prompts/read-guidelines.md");
    expect(guidelines).toEqual([
      'read: use `mode: "verbatim"` for read-only files you will not edit (docs, config, `README`, `SKILL.md`).',
      'read: on code files over ~200 lines, start with `mode: "outline"`. Edit a declaration line directly from its anchor; otherwise fetch only the target body via `{ offset, limit }` (always pass an explicit `limit`: one span under 150 lines, or a 60-line window inside larger functions).',
    ]);
  });

  it("loads the lean snippet with HASH│content and mode", () => {
    const snippet = loadP("../prompts/read-snippet.md");
    expect(snippet).toContain("mode?");
    expect(snippet).toContain("HASH│content");
  });
});
