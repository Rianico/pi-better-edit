/** #454 round-1/2: `sliceServedLines` must not spread unbounded rows into `Math.max`, and a trailing LF must not mint a phantom slice. */
import { describe, expect, it } from "vitest";
import { SERVED_MAX_LINES } from "../../src/constants.js";
import { sliceServedLines } from "../../src/served-session/anchor-line-map.js";

describe("sliceServedLines (#454 round-1)", () => {
  it("handles SERVED_MAX_LINES requested rows without a spread RangeError", () => {
    const lineCount = SERVED_MAX_LINES;
    const content = Array.from({ length: lineCount }, (_, i) => `line-${i}`).join("\n") + "\n";
    const wanted = Array.from({ length: lineCount }, (_, i) => i + 1);
    const slices = sliceServedLines(content, wanted);
    expect(slices.size).toBe(lineCount);
    expect(slices.get(1)).toBe("line-0");
    expect(slices.get(lineCount)).toBe(`line-${lineCount - 1}`);
  });

  it("does not store the phantom line after a trailing LF", () => {
    const slices = sliceServedLines("a\nb\n", [1, 2, 3]);
    expect(slices.get(1)).toBe("a");
    expect(slices.get(2)).toBe("b");
    expect(slices.has(3)).toBe(false);
    expect(sliceServedLines("a\nb\n", [3]).size).toBe(0);
    expect(sliceServedLines("a\n\n", [2]).get(2)).toBe("");
    expect(sliceServedLines("a\n\n", [3]).has(3)).toBe(false);
  });
});
