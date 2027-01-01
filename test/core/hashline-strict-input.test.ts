import { describe, expect, it } from "vitest";
import { applyEdit } from "../../src/hashline/apply.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { resEdit, type HTEdit } from "../../src/hashline/resolve.js";
import { useTestHome } from "../support/fixtures";

const home = useTestHome();

describe("edit input validation", () => {
  it("writes bare HASH│ bytes through byte-exact", async () => {
    const file = "foo\nbar";
    const hashes = await lineHashes(file, home.testPath);
    const toolEdit: HTEdit = {
      anchor_from: hashes[0]!,
      anchor_to: hashes[0]!,
      text: `${hashes[0]!}│FOO`,
    };
    const result = applyEdit(file, resEdit(toolEdit), undefined, undefined, {
      filePath: home.testPath,
    });
    expect(result.content).toBe(`${hashes[0]!}│FOO\nbar`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("rejects array text before patch-prefix validation", () => {
    const toolEdit: HTEdit = {
      anchor_from: "ZZZZ",
      anchor_to: "ZZZZ",
      text: ["+ZZZ:foo"],
    } as unknown as HTEdit;
    expect(() => resEdit(toolEdit)).toThrow(
      /must be a string with \\n line separators, not an array/i,
    );
  });

  it("passes through numbered deletion rows as literal content", () => {
    const toolEdit: HTEdit = {
      anchor_from: "ZZZZ",
      anchor_to: "ZZZZ",
      text: "-1    foo",
    };
    const resolved = resEdit(toolEdit);
    expect(resolved.content_lines).toEqual(["-1    foo"]);
  });

  it("accepts plain literal content unchanged", () => {
    const toolEdit: HTEdit = {
      anchor_from: "ZZZZ",
      anchor_to: "ZZZZ",
      text: "bar",
    };
    const resolved = resEdit(toolEdit);
    expect(resolved.content_lines).toEqual(["bar"]);
  });

  it("preserves '#' comment lines that do not match the strict prefix", () => {
    const toolEdit: HTEdit = {
      anchor_from: "ZZZZ",
      anchor_to: "ZZZZ",
      text: "# keep me",
    };
    const resolved = resEdit(toolEdit);
    expect(resolved.content_lines).toEqual(["# keep me"]);
  });
});

describe("partial hash prefixes copied into content (issue #24)", () => {
  const file = "alpha\nbeta\ngamma\ndelta";

  function applyTool(toolEdit: HTEdit, precomputedHashes?: string[]) {
    return applyEdit(file, resEdit(toolEdit), undefined, precomputedHashes);
  }

  it("writes a bare prefix matching a file hash through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const betaHash = hashes[1]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `${betaHash}│### heading\nreal content`,
      },
      hashes,
    );
    expect(result.content).toBe(`${betaHash}│### heading\nreal content\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes a bare prefix from the file hash set through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const gammaHash = hashes[2]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `${gammaHash}│text`,
      },
      hashes,
    );
    expect(result.content).toBe(`${gammaHash}│text\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes never-served HASH│ lines through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: "ZZZ│one\nZZP│two",
      },
      hashes,
    );
    expect(result.content).toBe("ZZZ│one\nZZP│two\nbeta\ngamma\ndelta");
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes mixed literal and HASH│ lines through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: "ZZZ│one\nreal\nZZP│two",
      },
      hashes,
    );
    expect(result.content).toBe("ZZZ│one\nreal\nZZP│two\nbeta\ngamma\ndelta");
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes leading-space HASH│ bytes through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `  ${hashes[1]!}│  indented`,
      },
      hashes,
    );
    expect(result.content).toBe(`  ${hashes[1]!}│  indented\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("accepts a single legit 'TS: TypeScript' line without warning", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: "TS: TypeScript",
      },
      hashes,
    );
    expect(result.warnings ?? []).toEqual([]);
    expect(result.content).toContain("TS: TypeScript");
  });

  it("does not false-positive on shorter valid-content prefixes like '#' or '+'", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool({ anchor_from: anchor, anchor_to: anchor, text: "# heading" }, hashes);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes long HASH│ lines through byte-exact without truncation", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const betaHash = hashes[1]!;
    const longLine = `${betaHash}│${"y".repeat(500)}`;
    const result = applyTool({ anchor_from: anchor, anchor_to: anchor, text: longLine }, hashes);
    expect(result.content).toBe(`${longLine}\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });
});

describe("diff preview rows copied into content", () => {
  const file = "alpha\nbeta\ngamma\ndelta";

  function applyTool(toolEdit: HTEdit, precomputedHashes?: string[]) {
    return applyEdit(file, resEdit(toolEdit), undefined, precomputedHashes);
  }

  it("writes +HASH│ bytes through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `+${hashes[1]!}│### heading\nreal content`,
      },
      hashes,
    );
    expect(result.content).toBe(`+${hashes[1]!}│### heading\nreal content\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes -HASH│ and -   │ bytes through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `-${hashes[1]!}│one\n-   │two`,
      },
      hashes,
    );
    expect(result.content).toBe(`-${hashes[1]!}│one\n-   │two\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("leaves numbered deletion rows as literal content without warning", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool({ anchor_from: anchor, anchor_to: anchor, text: "-1    foo" }, hashes);
    expect(result.content).toBe("-1    foo\nbeta\ngamma\ndelta");
    expect(result.warnings ?? []).toEqual([]);
  });

  it("leaves plain +x / -x unified-diff lines as literal content without warning", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: "+added\n-removed",
      },
      hashes,
    );
    expect(result.content).toBe("+added\n-removed\nbeta\ngamma\ndelta");
    expect(result.warnings ?? []).toEqual([]);
  });
});

describe("diff-prefix false-positive guards (tightened shapes)", () => {
  const file = "alpha\nbeta\ngamma\ndelta";

  function applyTool(toolEdit: HTEdit, precomputedHashes?: string[]) {
    return applyEdit(file, resEdit(toolEdit), undefined, precomputedHashes);
  }

  it("leaves literal '+ HASH│' content with a space after the plus untouched", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `+ ${hashes[1]!}│one`,
      },
      hashes,
    );
    expect(result.content).toBe(`+ ${hashes[1]!}│one\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("leaves literal '- HASH│' content with a space after the minus untouched", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `- ${hashes[1]!}│one`,
      },
      hashes,
    );
    expect(result.content).toBe(`- ${hashes[1]!}│one\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("leaves literal '+ abc│' / '- xyz│' lines untouched", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: "+ abc│def\n- xyz│uvw",
      },
      hashes,
    );
    expect(result.content).toBe("+ abc│def\n- xyz│uvw\nbeta\ngamma\ndelta");
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes exact +HASH│ rows through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `+${hashes[1]!}│one`,
      },
      hashes,
    );
    expect(result.content).toBe(`+${hashes[1]!}│one\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes exact -HASH│ and -   │ rows through byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const result = applyTool(
      {
        anchor_from: anchor,
        anchor_to: anchor,
        text: `-${hashes[1]!}│one\n-   │two`,
      },
      hashes,
    );
    expect(result.content).toBe(`-${hashes[1]!}│one\n-   │two\nbeta\ngamma\ndelta`);
    expect(result.warnings ?? []).toEqual([]);
  });
});

describe("literal bytes reach disk unchanged (#126)", () => {
  const file = "alpha\nbeta\ngamma\ndelta";

  function applyTool(
    toolEdit: import("../../src/hashline/resolve.js").HTEdit,
    precomputedHashes?: string[],
  ) {
    return applyEdit(file, resEdit(toolEdit), undefined, precomputedHashes);
  }

  it("writes abc│text, leading-space, KEY│value, bullet, and ASCII pipe byte-exact", async () => {
    const hashes = await lineHashes(file, home.testPath);
    const anchor = hashes[0]!;
    const cases = ["abc│text", "   abc│text", "KEY│value", "- wUp│    pass", "abc|text"];
    for (const literal of cases) {
      const result = applyTool({ anchor_from: anchor, anchor_to: anchor, text: literal }, hashes);
      expect(result.content).toBe(`${literal}\nbeta\ngamma\ndelta`);
      expect(result.warnings ?? []).toEqual([]);
    }
  });
});
