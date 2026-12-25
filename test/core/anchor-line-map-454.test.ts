/** #454 round-1: `sliceServedLines` must not spread >100k rows into `Math.max`. */
import { describe, expect, it } from "vitest";
import { sliceServedLines } from "../../src/served-session/anchor-line-map.js";

describe("sliceServedLines (#454 round-1)", () => {
  it("handles more than 100k requested rows without a spread RangeError", () => {
    const lineCount = 120_000;
    const content = Array.from({ length: lineCount }, (_, i) => `line-${i}`).join("\n") + "\n";
    const wanted = Array.from({ length: lineCount }, (_, i) => i + 1);
    const slices = sliceServedLines(content, wanted);
    expect(slices.size).toBe(lineCount);
    expect(slices.get(1)).toBe("line-0");
    expect(slices.get(lineCount)).toBe(`line-${lineCount - 1}`);
  });
});
