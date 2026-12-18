import { beforeAll, describe, expect, it } from "vitest";
import { genDiff } from "../../src/edit-diff.js";
import { contentOnlyHashes, initHasher } from "../../src/hashline/hash-identity.js";

beforeAll(async () => {
  await initHasher();
});

const linesOf = (count: number, prefix = "line"): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}_${index + 1}`);
const withTrailing = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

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
});
