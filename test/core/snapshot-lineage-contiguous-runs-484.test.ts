import { describe, expect, it, vi } from "vitest";

import { contiguousRunsOf } from "../../src/snapshot-lineage.js";

// Ref: https://github.com/Rianico/pi-better-edit/issues/484 — frozen pre-fast-path Set+sort reference; oracle equality pins fast-path semantics for every input shape, floats and NaN included, where the +1 check decides.
function referenceContiguousRunsOf(
  positions: readonly number[],
): Array<{ start: number; endExclusive: number }> {
  const sorted = [...new Set(positions)].sort((a, b) => a - b);
  const runs: Array<{ start: number; endExclusive: number }> = [];
  for (const position of sorted) {
    const last = runs[runs.length - 1];
    if (last !== undefined && position === last.endExclusive) last.endExclusive = position + 1;
    else runs.push({ start: position, endExclusive: position + 1 });
  }
  return runs;
}

const ascending2000 = Array.from({ length: 2000 }, (_, i) => i);

const CASES: Array<{ name: string; positions: readonly number[] }> = [
  { name: "empty", positions: [] },
  { name: "single", positions: [7] },
  { name: "single negative", positions: [-4] },
  { name: "single float", positions: [1.5] },
  { name: "single NaN", positions: [Number.NaN] },
  { name: "single Infinity", positions: [Number.POSITIVE_INFINITY] },
  { name: "ascending contiguous from 0", positions: [0, 1, 2, 3, 4] },
  {
    name: "ascending contiguous offset",
    positions: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
  },
  { name: "ascending contiguous 2000", positions: ascending2000 },
  { name: "ascending contiguous negatives", positions: [-3, -2, -1, 0, 1] },
  { name: "ascending contiguous floats unit-spaced", positions: [1.5, 2.5, 3.5] },
  { name: "ascending floats non-unit gap", positions: [1.5, 3.5] },
  { name: "ascending multi-run with gaps", positions: [1, 2, 5, 6, 9] },
  { name: "unsorted interleaved", positions: [9, 1, 5, 2, 6] },
  { name: "unsorted forming one run", positions: [3, 1, 2, 0] },
  { name: "duplicates in-run", positions: [1, 2, 2, 3] },
  { name: "duplicates scattered", positions: [5, 1, 5, 3, 1] },
  { name: "duplicate NaN", positions: [Number.NaN, Number.NaN] },
  { name: "NaN mixed with integers", positions: [1, Number.NaN, 2] },
  { name: "NaN first", positions: [Number.NaN, 1, 2] },
  { name: "reverse descending", positions: [5, 4, 3, 2, 1, 0] },
  { name: "reverse descending 2000", positions: [...ascending2000].reverse() },
  { name: "mixed duplicates unsorted floats", positions: [2.5, 1.5, 2.5, 0.5] },
  { name: "negative positions unsorted", positions: [-1, -3, -2, 10] },
  { name: "duplicate Infinity", positions: [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY] },
];

describe("contiguousRunsOf ascending-contiguous fast path (#484)", () => {
  it.each(CASES)("matches the frozen reference for $name", ({ positions }) => {
    const expected = referenceContiguousRunsOf(positions);
    expect(contiguousRunsOf(positions)).toEqual(expected);
  });

  it("does not mutate its input, including on the fast path", () => {
    const contiguous = Object.freeze([4, 5, 6, 7]);
    expect(contiguousRunsOf(contiguous)).toEqual([{ start: 4, endExclusive: 8 }]);
    expect([...contiguous]).toEqual([4, 5, 6, 7]);
    const unsorted = Object.freeze([3, 1, 2]);
    expect(contiguousRunsOf(unsorted)).toEqual([{ start: 1, endExclusive: 4 }]);
    expect([...unsorted]).toEqual([3, 1, 2]);
  });

  it("never sorts on the ascending-contiguous fast path (empty, single, contiguous)", () => {
    for (const positions of [[], [7], [0, 1, 2, 3, 4], ascending2000] as const) {
      const expected = referenceContiguousRunsOf(positions);
      const sortSpy = vi.spyOn(Array.prototype, "sort");
      let sortCalls: number;
      let actual: ReturnType<typeof contiguousRunsOf>;
      try {
        actual = contiguousRunsOf(positions);
        sortCalls = sortSpy.mock.calls.length;
      } finally {
        sortSpy.mockRestore();
      }
      expect(sortCalls).toBe(0);
      expect(actual).toEqual(expected);
    }
  });

  it("still sorts on the fallback and stays oracle-equal for unsorted and duplicate inputs", () => {
    for (const positions of [
      [3, 1, 2],
      [1, 2, 2, 3],
      [5, 4, 3, 2, 1],
      [5, 1, 5, 3, 1],
    ] as const) {
      const expected = referenceContiguousRunsOf(positions);
      const sortSpy = vi.spyOn(Array.prototype, "sort");
      let sortCalls: number;
      let actual: ReturnType<typeof contiguousRunsOf>;
      try {
        actual = contiguousRunsOf(positions);
        sortCalls = sortSpy.mock.calls.length;
      } finally {
        sortSpy.mockRestore();
      }
      expect(sortCalls).toBeGreaterThanOrEqual(1);
      expect(actual).toEqual(expected);
    }
  });
});
