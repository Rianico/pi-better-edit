import { diffLines } from "diff";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("diff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("diff")>();
  return { ...actual, diffLines: vi.fn(actual.diffLines) };
});

import { genDiff } from "../../src/edit-diff.js";
import { ALPHA } from "../../src/hashline/alphabet.js";
import { contentOnlyHashes } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";

afterEach(() => {
  vi.mocked(diffLines).mockClear();
});

beforeAll(async () => {
  await initHasher();
});

const linesOf = (count: number, prefix = "line"): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}_${index + 1}`);
const withTrailing = (lines: readonly string[]): string => `${lines.join("\n")}\n`;
const withNoTrailing = (lines: readonly string[]): string => lines.join("\n");

function anchorAt(index: number): string {
  const base = ALPHA.length;
  let rest = index;
  const chars: string[] = [];
  for (let position = 0; position < 4; position++) {
    chars.push(ALPHA[rest % base]!);
    rest = Math.floor(rest / base);
  }
  return chars.reverse().join("");
}

describe("genDiff bounded to edited intervals", () => {
  it("renders a middle edit with context and exact anchors", () => {
    const oldLines = linesOf(100);
    const newLines = [...oldLines];
    newLines[50] = "changed_51";
    const oldContent = withTrailing(oldLines);
    const newContent = withTrailing(newLines);
    const oldH = contentOnlyHashes(oldContent);
    const newH = contentOnlyHashes(newContent);
    const result = genDiff(oldContent, newContent, 2, newH, oldH);
    expect(result.diff).toBe(
      [
        " ...",
        ` ${newH[48]}│line_49`,
        ` ${newH[49]}│line_50`,
        `-${oldH[50]}│line_51`,
        `+${newH[50]}│changed_51`,
        ` ${newH[51]}│line_52`,
        ` ${newH[52]}│line_53`,
      ].join("\n"),
    );
    expect(result.firstChangedLine).toBe(51);
    expect(result.lastChangedLine).toBe(51);
    expect(result.servedRows).toEqual([
      { position: 48, hash: newH[48] },
      { position: 49, hash: newH[49] },
      { position: 50, hash: newH[50] },
      { position: 51, hash: newH[51] },
      { position: 52, hash: newH[52] },
    ]);
    expect(result.removedLineCount).toBe(1);
    expect(result.unservedRemovedLines).toEqual([]);
  });

  it("renders interleaved edits with the same markers and anchors", () => {
    const oldLines = linesOf(20);
    const newLines = [...oldLines];
    newLines[4] = "changed_5";
    newLines[14] = "changed_15";
    const oldContent = withTrailing(oldLines);
    const newContent = withTrailing(newLines);
    const oldH = contentOnlyHashes(oldContent);
    const newH = contentOnlyHashes(newContent);
    const result = genDiff(oldContent, newContent, 1, newH, oldH);
    expect(result.diff).toBe(
      [
        " ...",
        ` ${newH[3]}│line_4`,
        `-${oldH[4]}│line_5`,
        `+${newH[4]}│changed_5`,
        ` ${newH[5]}│line_6`,
        " ... [7 lines untouched] ...",
        ` ${newH[13]}│line_14`,
        `-${oldH[14]}│line_15`,
        `+${newH[14]}│changed_15`,
        ` ${newH[15]}│line_16`,
      ].join("\n"),
    );
    expect(result.firstChangedLine).toBe(5);
    expect(result.lastChangedLine).toBe(15);
    expect(result.servedRows.map((row) => row.position)).toEqual([3, 4, 5, 13, 14, 15]);
    expect(result.removedLineCount).toBe(2);
  });

  it("renders a first-line edit with no leading marker and a last-line edit with a leading marker", () => {
    const baseLines = linesOf(10);
    const firstOld = withTrailing(baseLines);
    const firstNewLines = [...baseLines];
    firstNewLines[0] = "changed_1";
    const firstNewContent = withTrailing(firstNewLines);
    const firstOldH = contentOnlyHashes(firstOld);
    const firstNewH = contentOnlyHashes(firstNewContent);
    const first = genDiff(firstOld, firstNewContent, 2, firstNewH, firstOldH);
    expect(first.diff).toBe(
      [
        `-${firstOldH[0]}│line_1`,
        `+${firstNewH[0]}│changed_1`,
        ` ${firstNewH[1]}│line_2`,
        ` ${firstNewH[2]}│line_3`,
      ].join("\n"),
    );
    expect(first.firstChangedLine).toBe(1);
    expect(first.lastChangedLine).toBe(1);

    const lastOld = withTrailing(baseLines);
    const lastNewLines = [...baseLines];
    lastNewLines[9] = "changed_10";
    const lastNewContent = withTrailing(lastNewLines);
    const lastOldH = contentOnlyHashes(lastOld);
    const lastNewH = contentOnlyHashes(lastNewContent);
    const last = genDiff(lastOld, lastNewContent, 2, lastNewH, lastOldH);
    expect(last.diff).toBe(
      [
        " ...",
        ` ${lastNewH[7]}│line_8`,
        ` ${lastNewH[8]}│line_9`,
        `-${lastOldH[9]}│line_10`,
        `+${lastNewH[9]}│changed_10`,
      ].join("\n"),
    );
    expect(last.firstChangedLine).toBe(10);
    expect(last.lastChangedLine).toBe(10);
  });

  it("renders a no-op range as an empty diff with no served rows", () => {
    const content = withTrailing(linesOf(50));
    const hashes = contentOnlyHashes(content);
    const result = genDiff(content, content, 2, hashes, hashes);
    expect(result.diff).toBe("");
    expect(result.firstChangedLine).toBeUndefined();
    expect(result.lastChangedLine).toBeUndefined();
    expect(result.servedRows).toEqual([]);
    expect(result.unservedRemovedLines).toEqual([]);
    expect(result.removedLineCount).toBe(0);
  });

  it("calls Diff.diffLines on the bounded middle slice for a large-file local edit", () => {
    const oldLines = linesOf(30_000);
    const newLines = [...oldLines];
    newLines[14_999] = "changed_15000";
    const oldContent = withTrailing(oldLines);
    const newContent = withTrailing(newLines);
    const oldH = Array.from({ length: oldLines.length }, (_, index) => anchorAt(index + 1));
    const newH = [...oldH];
    newH[14_999] = anchorAt(oldLines.length + 1);
    const diffLinesSpy = vi.mocked(diffLines);

    const result = genDiff(oldContent, newContent, 2, newH, oldH);

    expect(diffLinesSpy).toHaveBeenCalledTimes(1);
    const [oldArg, newArg] = diffLinesSpy.mock.calls[0]!;
    expect(oldArg).toBe("line_15000\n");
    expect(newArg).toBe("changed_15000\n");
    expect(String(oldArg).length).toBeLessThan(oldContent.length / 1_000);
    expect(result.firstChangedLine).toBe(15_000);
    expect(result.lastChangedLine).toBe(15_000);
  });

  it("keeps a duplicate-text boundary bounded when its line identity is unique", () => {
    const oldContent = "dup\ndup\na\nb\n";
    const newContent = "CHANGED\ndup\na\nb\n";
    const oldH = ["AAAA", "BBBB", "CCCC", "DDDD"];
    const newH = ["EEEE", "BBBB", "CCCC", "DDDD"];
    const diffLinesSpy = vi.mocked(diffLines);

    const result = genDiff(oldContent, newContent, 3, newH, oldH);

    expect(diffLinesSpy).toHaveBeenCalledTimes(1);
    expect(diffLinesSpy.mock.calls[0]).toEqual(["dup\n", "CHANGED\n"]);
    expect(result.diff).toBe(
      [
        `-${oldH[0]}│dup`,
        `+${newH[0]}│CHANGED`,
        ` ${newH[1]}│dup`,
        ` ${newH[2]}│a`,
        ` ${newH[3]}│b`,
      ].join("\n"),
    );
  });

  it("falls back to whole-content Myers when a duplicate boundary has no unique identity", () => {
    const oldContent = "dup\ndup\na\nb\n";
    const newContent = "CHANGED\ndup\na\nb\n";
    const oldH = ["AAAA", "AAAA", "BBBB", "CCCC"];
    const newH = ["DDDD", "AAAA", "BBBB", "CCCC"];
    const diffLinesSpy = vi.mocked(diffLines);

    const result = genDiff(oldContent, newContent, 2, newH, oldH);

    expect(diffLinesSpy).toHaveBeenCalledTimes(1);
    expect(diffLinesSpy.mock.calls[0]).toEqual([oldContent, newContent]);
    expect(result.diff).toBe(
      [
        `+${newH[0]}│CHANGED`,
        ` ${newH[1]}│dup`,
        `-${oldH[1]}│dup`,
        ` ${newH[2]}│a`,
        ` ${newH[3]}│b`,
      ].join("\n"),
    );
  });

  it("refines a bounded Myers pairing that disagrees with the line anchors", () => {
    const oldContent = "header\ndup\ndup\nmid\nfooter\n";
    const newContent = "header\nchanged\ndup\nMID\nfooter\n";
    const oldH = ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE"];
    const newH = ["AAAA", "FFFF", "CCCC", "GGGG", "EEEE"];
    const diffLinesSpy = vi.mocked(diffLines);

    const result = genDiff(oldContent, newContent, 2, newH, oldH);

    expect(diffLinesSpy).toHaveBeenCalledTimes(1);
    expect(diffLinesSpy.mock.calls[0]).toEqual(["dup\ndup\nmid\n", "changed\ndup\nMID\n"]);
    expect(result.diff).toBe(
      [
        ` ${newH[0]}│header`,
        `-${oldH[1]}│dup`,
        `+${newH[1]}│changed`,
        ` ${newH[2]}│dup`,
        `-${oldH[3]}│mid`,
        `+${newH[3]}│MID`,
        ` ${newH[4]}│footer`,
      ].join("\n"),
    );
    expect(result.servedRows).toEqual([
      { position: 0, hash: newH[0] },
      { position: 1, hash: newH[1] },
      { position: 2, hash: newH[2] },
      { position: 3, hash: newH[3] },
      { position: 4, hash: newH[4] },
    ]);
  });

  it("renders local edits on inputs without a trailing newline", () => {
    const oldLines = ["a", "b", "c"];
    const newLines = ["a", "B", "c"];
    const oldContent = withNoTrailing(oldLines);
    const newContent = withNoTrailing(newLines);
    const oldH = contentOnlyHashes(oldContent);
    const newH = contentOnlyHashes(newContent);

    const middle = genDiff(oldContent, newContent, 2, newH, oldH);
    expect(middle.diff).toBe(
      [` ${newH[0]}│a`, `-${oldH[1]}│b`, `+${newH[1]}│B`, ` ${newH[2]}│c`].join("\n"),
    );
    expect(middle.servedRows).toEqual([
      { position: 0, hash: newH[0] },
      { position: 1, hash: newH[1] },
      { position: 2, hash: newH[2] },
    ]);

    const lastOld = withNoTrailing(["a", "b"]);
    const lastNew = withNoTrailing(["a", "B"]);
    const lastOldH = contentOnlyHashes(lastOld);
    const lastNewH = contentOnlyHashes(lastNew);
    const last = genDiff(lastOld, lastNew, 2, lastNewH, lastOldH);
    expect(last.diff).toBe(
      [` ${lastNewH[0]}│a`, `-${lastOldH[1]}│b`, `+${lastNewH[1]}│B`].join("\n"),
    );
  });

  it("falls back to whole-content Myers when final-newline presence differs", () => {
    const oldContent = "a\nb";
    const newContent = "a\nb\n";
    const oldH = contentOnlyHashes(oldContent);
    const newH = contentOnlyHashes(newContent);
    const diffLinesSpy = vi.mocked(diffLines);

    const result = genDiff(oldContent, newContent, 2, newH, oldH);

    expect(diffLinesSpy).toHaveBeenCalledTimes(1);
    expect(diffLinesSpy.mock.calls[0]).toEqual([oldContent, newContent]);
    expect(result.diff).toBe([` ${newH[0]}│a`, `-${oldH[1]}│b`, `+${newH[1]}│b`].join("\n"));
  });
});
