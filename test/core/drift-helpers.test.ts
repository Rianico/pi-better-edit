import { describe, expect, it } from "vitest";
import {
  currentPositionOfDrifted,
  currentPositionOfDriftedFromPositions,
} from "../../src/served-session/drift-helpers.js";

/**
 * Characterization tests for the third rebase mechanism (CAND-9):
 * `currentPositionOfDrifted` maps a drifted served index to a current-file position by
 * stepping one line off the NEAREST SURVIVING served anchor (below first, then above),
 * and falls back to `servedIndex + delta` only when no served anchor survives — the
 * ADR-0023 position-fallback tier. They pin CURRENT semantics, weaknesses included, so
 * later consolidation can see the floor: "nearest" is nearest in SERVED-index space;
 * the below tier wins even when the above survivor is closer in current space; a
 * `surviving` hash absent from `currentPositions` yields NaN through the `!` assertion;
 * and the drifted slot's own anchor is never probed.
 * Ref: docs/.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md
 */
describe("currentPositionOfDrifted (characterization — ADR-0023 position-fallback rebase)", () => {
  it("uses the nearest surviving anchor below: its current position + 1", () => {
    const served = ["a01", "b02", "c03", "d04"];
    const currentPositions = new Map([
      ["a01", 0],
      ["b02", 5],
      ["c03", 6],
    ]);
    const surviving = new Set(["a01", "b02", "c03"]);
    expect(currentPositionOfDrifted(served, currentPositions, surviving, 3, 0)).toBe(7);
  });

  it("falls back to the nearest surviving anchor above when nothing survives below: current position - 1", () => {
    const served = ["g00", "h01", "i02"];
    const currentPositions = new Map([["i02", 9]]);
    const surviving = new Set(["i02"]);
    expect(currentPositionOfDrifted(served, currentPositions, surviving, 0, 2)).toBe(8);
  });

  it("prefers below over above even when the above anchor is nearer in current coordinates", () => {
    const served = ["a01", "X02", "b03"];
    const currentPositions = new Map([
      ["a01", 50],
      ["b03", 3],
    ]);
    const surviving = new Set(["a01", "b03"]);
    expect(currentPositionOfDrifted(served, currentPositions, surviving, 1, 0)).toBe(51);
  });

  it("skips null (never-served) slots while scanning for a survivor", () => {
    const served = ["a01", null, null, "b02", "c03"];
    const currentPositions = new Map([
      ["a01", 10],
      ["b02", 11],
    ]);
    const surviving = new Set(["a01", "b02"]);
    expect(currentPositionOfDrifted(served, currentPositions, surviving, 4, 0)).toBe(12);
  });

  it("never probes the drifted slot's own anchor — the scan starts strictly below/above", () => {
    const served = ["a01", "d02"];
    const currentPositions = new Map([["d02", 7]]);
    const surviving = new Set(["d02"]);
    expect(currentPositionOfDrifted(served, currentPositions, surviving, 1, -1)).toBe(0);
  });

  it("returns NaN when a surviving hash is absent from currentPositions (pinned fragility)", () => {
    const result = currentPositionOfDrifted(
      ["a01", "X02", "Z03"],
      new Map([["X02", 4]]),
      new Set(["a01"]),
      2,
      0,
    );
    expect(result).toBeNaN();
  });

  it("falls back to servedIndex + delta when no served anchor survives at all", () => {
    const served = ["a01", "b02", "c03"];
    expect(currentPositionOfDrifted(served, new Map(), new Set(), 1, -2)).toBe(-1);
  });

  it("handles an empty served array via the position fallback", () => {
    expect(currentPositionOfDrifted([], new Map(), new Set(), 0, 3)).toBe(3);
  });
});

describe("currentPositionOfDriftedFromPositions (sparse survivor list)", () => {
  const currentPositions = new Map([
    ["a01", 0],
    ["b02", 5],
    ["c03", 6],
    ["d02", 7],
    ["i02", 9],
  ]);
  const positionOf = (hash: string): number => currentPositions.get(hash)!;

  it("matches the map/set helper across below, above, own-slot, null and fallback cases", () => {
    const cases: Array<{
      served: (string | null)[];
      positions: number[];
      index: number;
      delta: number;
    }> = [
      { served: ["a01", "b02", "c03", "d02"], positions: [0, 1, 2], index: 3, delta: 0 },
      { served: ["g00", "h01", "i02"], positions: [2], index: 0, delta: 2 },
      { served: ["a01", "X02", "b03"], positions: [0], index: 1, delta: 0 },
      { served: ["a01", null, null, "b02", "c03"], positions: [0, 3], index: 4, delta: 0 },
      { served: ["a01", "d02"], positions: [1], index: 1, delta: -1 },
      { served: ["a01", "b02", "c03"], positions: [], index: 1, delta: -2 },
      { served: [], positions: [], index: 0, delta: 3 },
    ];
    for (const { served, positions, index, delta } of cases) {
      const surviving = new Set(positions.map((p) => served[p]!));
      expect(
        currentPositionOfDriftedFromPositions(served, positions, positionOf, index, delta),
      ).toBe(currentPositionOfDrifted(served, currentPositions, surviving, index, delta));
    }
  });

  it("binary-searches a long survivor list and skips an own-slot match", () => {
    const served = Array.from({ length: 100 }, (_, i) => `h${i}`);
    const positions = Array.from({ length: 100 }, (_, i) => i).filter((i) => i % 2 === 0);
    const current = new Map(served.map((hash, i) => [hash, i]));
    const lookup = (hash: string): number => current.get(hash)!;
    expect(currentPositionOfDriftedFromPositions(served, positions, lookup, 49, 0)).toBe(49);
    expect(currentPositionOfDriftedFromPositions(served, positions, lookup, 50, 0)).toBe(49);
    expect(currentPositionOfDriftedFromPositions(served, positions, lookup, 0, 0)).toBe(1);
    expect(currentPositionOfDriftedFromPositions(served, positions, lookup, 99, 0)).toBe(99);
  });
});
