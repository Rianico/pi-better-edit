/**
 * #454 zero-split `genDiffFromLines`: caller-held lines (splitLines semantics, as a
 * `LineTable` holds them) must render byte-identically to the content-string
 * `genDiff`, including empty sides, the removed-line cap, and context boundaries.
 */
import { describe, expect, it } from "vitest";
import { genDiff, genDiffFromLines } from "../../src/edit-diff.js";
import { splitLines } from "../../src/utils.js";

function both(
  oldContent: string,
  newContent: string,
  contextLines: number,
  newHashes?: string[],
  oldHashes?: string[],
  served?: readonly (string | null)[],
  dryRun = false,
) {
  const viaLines = genDiffFromLines({
    oldContent,
    newContent,
    oldLines: splitLines(oldContent),
    newLines: splitLines(newContent),
    contextLines,
    newContentHashes: newHashes,
    oldContentHashes: oldHashes,
    served,
    dryRun,
  });
  const viaContent = genDiff(
    oldContent,
    newContent,
    contextLines,
    newHashes,
    oldHashes,
    undefined,
    served,
    dryRun,
  );
  expect(viaLines).toEqual(viaContent);
  return viaLines;
}

const H = (n: number): string[] => Array.from({ length: n }, (_, i) => `h${i}`);

describe("genDiffFromLines parity (#454)", () => {
  it("empty old and empty new", () => {
    expect(both("", "", 2, H(1), H(1)).diff).toBe("");
    expect(both("", "a\nb\n", 2, H(2), H(1)).removedLineCount).toBe(0);
    expect(both("a\nb\n", "", 2, H(1), H(2)).removedLineCount).toBe(2);
  });

  it("all-removed cap and context boundaries", () => {
    const oldContent = Array.from({ length: 30 }, (_, i) => `old${i}`).join("\n") + "\n";
    const result = both(oldContent, "keep\n", 1, H(1), H(30));
    expect(result.diff).toContain("[26 lines deleted]");
    expect(result.removedLineCount).toBe(30);
    const withMirror = both(oldContent, "keep\n", 1, H(1), H(30), [
      ...Array.from({ length: 29 }, () => "s"),
      null,
    ]);
    expect(withMirror.unservedRemovedLines).toEqual([30]);
  });

  it("no trailing newline, LF-only, and duplicate suffix boundary", () => {
    both("a\nb\nc", "a\nx\nc", 2, H(3), H(3));
    both("dup\ndup\ndup\n", "dup\ndup\n", 2, H(2), H(3));
    both("same\nsame\n", "same\nsame\n", 0, H(2), H(2));
    both("x\n", "x\ny", 2, H(2), H(1));
  });

  it("dryRun blanks added gutters and records no served rows in both entries", () => {
    const result = both("a\n", "a\nb\n", 1, H(2), H(1), undefined, true);
    expect(result.servedRows).toEqual([]);
    expect(result.diff).toContain("+    ");
  });

  it("large untouched prefix/suffix context collapses identically", () => {
    const prefix = Array.from({ length: 40 }, (_, i) => `p${i}`).join("\n");
    const suffix = Array.from({ length: 40 }, (_, i) => `s${i}`).join("\n");
    const oldContent = `${prefix}\nold\n${suffix}\n`;
    const newContent = `${prefix}\nnew\n${suffix}\n`;
    const result = both(oldContent, newContent, 2, H(82), H(82));
    expect(result.diff).toContain("...\n h38│p38");
    expect(result.firstChangedLine).toBe(41);
    expect(result.lastChangedLine).toBe(41);
  });

  it("never splits the full common prefix/suffix edges (range parts, #454 round-1)", () => {
    const prefix = Array.from({ length: 20_000 }, (_, i) => `prefix-line-${i}`);
    const suffix = Array.from({ length: 20_000 }, (_, i) => `suffix-line-${i}`);
    const oldContent = `${prefix.join("\n")}\nold\n${suffix.join("\n")}\n`;
    const newContent = `${prefix.join("\n")}\nnew\n${suffix.join("\n")}\n`;
    const receivers: number[] = [];
    const original = String.prototype.split;
    String.prototype.split = function (this: string, separator?: string | RegExp, limit?: number) {
      if (separator === "\n") receivers.push(this.length);
      return Reflect.apply(original, this, [separator, limit]) as string[];
    } as typeof String.prototype.split;
    try {
      const result = genDiffFromLines({
        oldContent,
        newContent,
        oldLines: [...prefix, "old", ...suffix],
        newLines: [...prefix, "new", ...suffix],
        contextLines: 1,
        newContentHashes: H(40_002),
        oldContentHashes: H(40_002),
      });
      expect(result.diff).toContain("new");
    } finally {
      String.prototype.split = original;
    }
    expect(Math.max(...receivers, 0)).toBeLessThan(1000);
  });
});
