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

  it("keeps read-guidelines.md pruned to zero redundant prose", () => {
    const guidelines = loadGuide("../prompts/read-guidelines.md");
    expect(guidelines).toEqual([]);
  });

  it("loads the lean snippet with HASH│content and mode", () => {
    const snippet = loadP("../prompts/read-snippet.md");
    expect(snippet).toContain("mode?");
    expect(snippet).toContain("HASH│content");
  });
});
