/**
 * #454 differential parity: `pairLineage` (single-sort accessor core) must produce
 * byte-identical pairings to the pre-change sequence — snapshot pairing (with its
 * own assert) → homogeneous carry → assert again.
 *
 * Round-1 (#454 review): the oracle is a FROZEN, independent reference written
 * below from the spec rules with local counts and a straightforward O(n²)
 * sort/assert — it never calls the production `pairSnapshots`. A separate
 * assertion counts entry-array sorts during one `pairLineage` call to pin the
 * single-sort contract.
 */
import { describe, expect, it } from "vitest";
import {
  pairLineage,
  pairLineageCurrDigests,
  type LineageLine,
  type PairingOptions,
} from "../../src/hashline/patience-pairing.js";

type Canon = string | number;

interface Pin {
  prevLine: number;
  currLine: number;
}

function localCounts(values: readonly Canon[]): Map<Canon, number> {
  const counts = new Map<Canon, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function localSortedEntries(pairing: Map<number, number>): [number, number][] {
  return [...pairing.entries()].sort((a, b) => a[0] - b[0]);
}

/** Straightforward monotonicity assertion: sort once, then demand strict increase. */
function localAssertMonotonic(pairing: Map<number, number>): void {
  let lastCurr = 0;
  for (const [prev, curr] of localSortedEntries(pairing)) {
    if (curr <= lastCurr) throw new Error(`local monotonicity violation: ${prev} -> ${curr}`);
    lastCurr = curr;
  }
}

function frozenStableBackbone(pins: readonly Pin[]): Pin[] {
  const n = pins.length;
  if (n === 0) return [];
  const disp = (pin: Pin): number => Math.abs(pin.prevLine - pin.currLine);
  const len = Array.from({ length: n }, () => 1);
  const bestDispEnding = pins.map(disp);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      if (pins[j]!.currLine >= pins[i]!.currLine) continue;
      const candLen = len[j]! + 1;
      const candDisp = bestDispEnding[j]! + disp(pins[i]!);
      if (candLen > len[i]!) {
        len[i] = candLen;
        bestDispEnding[i] = candDisp;
      } else if (candLen === len[i]! && candDisp < bestDispEnding[i]!) {
        bestDispEnding[i] = candDisp;
      }
    }
  }
  const suffLen = Array.from({ length: n }, () => 1);
  const bestDispStarting = pins.map(disp);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = i + 1; j < n; j++) {
      if (pins[j]!.currLine <= pins[i]!.currLine) continue;
      const candLen = suffLen[j]! + 1;
      const candDisp = bestDispStarting[j]! + disp(pins[i]!);
      if (candLen > suffLen[i]!) {
        suffLen[i] = candLen;
        bestDispStarting[i] = candDisp;
      } else if (candLen === suffLen[i]! && candDisp < bestDispStarting[i]!) {
        bestDispStarting[i] = candDisp;
      }
    }
  }
  let totalLen = 0;
  let totalDisp = Infinity;
  for (let i = 0; i < n; i++) {
    if (len[i]! > totalLen) {
      totalLen = len[i]!;
      totalDisp = Infinity;
    }
    if (len[i]! === totalLen) totalDisp = Math.min(totalDisp, bestDispEnding[i]!);
  }
  const optimalAtRank = new Map<number, number>();
  const optimal: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const on =
      len[i]! + suffLen[i]! - 1 === totalLen &&
      bestDispEnding[i]! + bestDispStarting[i]! - disp(pins[i]!) === totalDisp;
    optimal.push(on);
    if (on) optimalAtRank.set(len[i]!, (optimalAtRank.get(len[i]!) ?? 0) + 1);
  }
  return pins.filter((_pin, i) => optimal[i] && optimalAtRank.get(len[i]!) === 1);
}

function frozenLeafPairs(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
): [number, number][] {
  const pCount = pEnd - pStart + 1;
  const cCount = cEnd - cStart + 1;
  const stride = cCount + 1;
  const suffix = new Int32Array((pCount + 1) * stride);
  for (let i = pCount - 1; i >= 0; i--)
    for (let j = cCount - 1; j >= 0; j--)
      suffix[i * stride + j] =
        prev[pStart - 1 + i]!.canonHash === curr[cStart - 1 + j]!.canonHash
          ? suffix[(i + 1) * stride + j + 1]! + 1
          : Math.max(suffix[(i + 1) * stride + j]!, suffix[i * stride + j + 1]!);
  const count = new Int32Array((pCount + 1) * stride);
  for (let i = pCount; i >= 0; i--) {
    for (let j = cCount; j >= 0; j--) {
      const at = i * stride + j;
      if (i === pCount || j === cCount || suffix[at] === 0) {
        count[at] = 1;
        continue;
      }
      const target = suffix[at]!;
      const diagonal = suffix[(i + 1) * stride + j + 1]!;
      let total = 0;
      if (suffix[(i + 1) * stride + j] === target) total += count[(i + 1) * stride + j]!;
      if (suffix[i * stride + j + 1] === target) total += count[i * stride + j + 1]!;
      if (diagonal === target) total -= count[(i + 1) * stride + j + 1]!;
      if (
        prev[pStart - 1 + i]!.canonHash === curr[cStart - 1 + j]!.canonHash &&
        diagonal + 1 === target
      )
        total += count[(i + 1) * stride + j + 1]!;
      count[at] = total > 2 ? 2 : total;
    }
  }
  if (count[0] !== 1) return [];
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < pCount && j < cCount) {
    const target = suffix[i * stride + j]!;
    if (target === 0) break;
    const diagonal = suffix[(i + 1) * stride + j + 1]!;
    if (
      prev[pStart - 1 + i]!.canonHash === curr[cStart - 1 + j]!.canonHash &&
      diagonal + 1 === target
    ) {
      pairs.push([pStart + i, cStart + j]);
      i++;
      j++;
    } else if (diagonal === target) i++;
    else if (suffix[(i + 1) * stride + j] === target) i++;
    else j++;
  }
  return pairs;
}

function frozenPairSnapshots(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = new Map<number, number>();
  let budget = options?.scanBudget ?? Math.max(100_000, 4 * (prev.length + curr.length));
  const align = (pStart: number, pEnd: number, cStart: number, cEnd: number): void => {
    if (pStart > pEnd || cStart > cEnd) return;
    const interval = pEnd - pStart + 1 + (cEnd - cStart + 1);
    if (budget < interval) return;
    budget -= interval;
    const prevCounts = localCounts(prev.slice(pStart - 1, pEnd).map((l) => l.canonHash));
    const currCounts = localCounts(curr.slice(cStart - 1, cEnd).map((l) => l.canonHash));
    const currPos = new Map<Canon, number>();
    for (let c = cStart; c <= cEnd; c++) currPos.set(curr[c - 1]!.canonHash, c);
    const pins: Pin[] = [];
    for (let p = pStart; p <= pEnd; p++) {
      const canon = prev[p - 1]!.canonHash;
      if (prevCounts.get(canon) !== 1 || currCounts.get(canon) !== 1) continue;
      const currLine = currPos.get(canon);
      if (currLine !== undefined) pins.push({ prevLine: p, currLine });
    }
    const stable = frozenStableBackbone(pins);
    if (stable.length > 0) {
      let pCursor = pStart;
      let cCursor = cStart;
      for (const pin of stable) {
        align(pCursor, pin.prevLine - 1, cCursor, pin.currLine - 1);
        pairing.set(pin.prevLine, pin.currLine);
        pCursor = pin.prevLine + 1;
        cCursor = pin.currLine + 1;
      }
      align(pCursor, pEnd, cCursor, cEnd);
      return;
    }
    const pCount = pEnd - pStart + 1;
    const cCount = cEnd - cStart + 1;
    if (
      pCount === cCount &&
      prev
        .slice(pStart - 1, pEnd)
        .every((row, k) => row.canonHash === curr[cStart - 1 + k]!.canonHash)
    ) {
      for (let k = 0; k < pCount; k++) pairing.set(pStart + k, cStart + k);
      return;
    }
    if (pCount > 2000 || cCount > 2000 || pCount * cCount > 4_000_000) return;
    for (const [p, c] of frozenLeafPairs(prev, curr, pStart, pEnd, cStart, cEnd)) pairing.set(p, c);
  };
  let prefix = 0;
  let suffix = 0;
  if (options?.trim !== false) {
    const prevFull = localCounts(prev.map((l) => l.canonHash));
    const currFull = localCounts(curr.map((l) => l.canonHash));
    const limit = Math.min(prev.length, curr.length);
    const forced = (canon: Canon): boolean =>
      prevFull.get(canon) === 1 && currFull.get(canon) === 1;
    while (
      prefix < limit &&
      prev[prefix]!.canonHash === curr[prefix]!.canonHash &&
      forced(prev[prefix]!.canonHash)
    )
      prefix++;
    while (
      suffix < limit - prefix &&
      prev[prev.length - 1 - suffix]!.canonHash === curr[curr.length - 1 - suffix]!.canonHash &&
      forced(prev[prev.length - 1 - suffix]!.canonHash)
    )
      suffix++;
  }
  if (prefix === 0 && suffix === 0) {
    align(1, prev.length, 1, curr.length);
  } else {
    const fullLength = prev.length + curr.length;
    if (budget >= fullLength) {
      budget -= fullLength;
      for (let line = 1; line <= prefix; line++) pairing.set(line, line);
      const pEnd = prev.length - suffix;
      const cEnd = curr.length - suffix;
      align(prefix + 1, pEnd, prefix + 1, cEnd);
      for (let offset = 1; offset <= suffix; offset++) pairing.set(pEnd + offset, cEnd + offset);
    }
  }
  localAssertMonotonic(pairing);
  return pairing;
}

/** Former homogeneous-run carry, restated locally over the frozen pairing. */
function frozenCarry(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  pairing: Map<number, number>,
): Map<number, number> {
  const sorted = localSortedEntries(pairing);
  const bounds: [number, number][] = [[0, 0]];
  for (const [p, c] of sorted) bounds.push([p, c]);
  bounds.push([prev.length + 1, curr.length + 1]);
  for (let i = 1; i < bounds.length; i++) {
    const [lowerPrev, lowerCurr] = bounds[i - 1]!;
    const [upperPrev, upperCurr] = bounds[i]!;
    const pStart = lowerPrev + 1;
    const pEnd = upperPrev - 1;
    const cStart = lowerCurr + 1;
    const cEnd = upperCurr - 1;
    if (pStart > pEnd || cStart > cEnd) continue;
    const first = curr[cStart - 1]!;
    if (first.rawHash === undefined) continue;
    const gapCounts = localCountsCurrRaw(curr, cStart, cEnd);
    if (gapCounts.size !== 1) continue;
    let carried = 0;
    let priorUniform = true;
    for (let p = pStart; p <= pEnd; p++) {
      const row = prev[p - 1];
      if (row === undefined || row.canonHash !== first.canonHash || row.rawHash !== first.rawHash) {
        priorUniform = false;
        break;
      }
      carried++;
    }
    if (!priorUniform) continue;
    const carry = Math.min(carried, cEnd - cStart + 1);
    for (let j = 0; j < carry; j++) pairing.set(pStart + j, cStart + j);
  }
  return pairing;
}

function localCountsCurrRaw(
  curr: readonly LineageLine[],
  cStart: number,
  cEnd: number,
): Map<unknown, number> {
  const counts = new Map<unknown, number>();
  for (let c = cStart; c <= cEnd; c++) {
    const raw = curr[c - 1]!.rawHash;
    counts.set(raw, (counts.get(raw) ?? 0) + 1);
  }
  return counts;
}

function oraclePairLineage(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = frozenCarry(prev, curr, frozenPairSnapshots(prev, curr, options));
  localAssertMonotonic(pairing);
  return pairing;
}

function sorted(map: Map<number, number>): [number, number][] {
  return [...map.entries()].sort((a, b) => a[0] - b[0]);
}

function lines(specs: readonly (readonly [string, string | undefined])[]): LineageLine[] {
  return specs.map(([canonHash, rawHash], i) => ({ lineNumber: i + 1, canonHash, rawHash }));
}

function countEntrySorts(run: () => void): number {
  const originalSort = Array.prototype.sort;
  let entrySorts = 0;
  Array.prototype.sort = function <T>(this: T[], compareFn?: (a: T, b: T) => number): T[] {
    const self = this as unknown[];
    if (
      self.length > 1 &&
      Array.isArray(self[0]) &&
      self[0].length === 2 &&
      typeof self[0][0] === "number" &&
      typeof self[0][1] === "number"
    )
      entrySorts++;
    return originalSort.call(this, compareFn) as T[];
  } as typeof Array.prototype.sort;
  try {
    run();
  } finally {
    Array.prototype.sort = originalSort;
  }
  return entrySorts;
}

describe("pairLineage parity (#454)", () => {
  it("matches the frozen oracle across an exhaustive small corpus", () => {
    const alphabet: readonly (readonly [string, string])[] = [
      ["A", "a"],
      ["B", "b"],
      ["C", "c"],
      ["D", "d"],
    ];
    const sequences: (readonly [string, string])[][] = [[]];
    for (let len = 1; len <= 3; len++) {
      const prevBase = sequences.filter((s) => s.length === len - 1);
      for (const base of prevBase) {
        for (const sym of alphabet) sequences.push([...base, sym]);
      }
    }
    for (const prevSpecs of sequences) {
      for (const currSpecs of sequences) {
        const prev = lines(prevSpecs);
        const curr = lines(currSpecs);
        expect(sorted(pairLineage(prev, curr))).toEqual(sorted(oraclePairLineage(prev, curr)));
        expect(sorted(pairLineage(prev, curr, { trim: false }))).toEqual(
          sorted(oraclePairLineage(prev, curr, { trim: false })),
        );
      }
    }
  });

  it("matches the frozen oracle across seeded randomized corpora (raw variants + legacy rows)", () => {
    let seed = 0x454454;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const canons = ["A", "B", "C"] as const;
    const makeSide = (len: number): LineageLine[] =>
      Array.from({ length: len }, (_, i) => {
        const canon = canons[Math.floor(rand() * canons.length)]!;
        const raw = rand() < 0.15 ? undefined : rand() < 0.5 ? `${canon}1` : `${canon}2`;
        return { lineNumber: i + 1, canonHash: canon, rawHash: raw };
      });
    for (let trial = 0; trial < 3000; trial++) {
      const prev = makeSide(Math.floor(rand() * 9));
      const curr = makeSide(Math.floor(rand() * 9));
      const variant = trial % 3;
      const options = variant === 0 ? { trim: false } : variant === 1 ? { trim: true } : undefined;
      expect(sorted(pairLineage(prev, curr, options))).toEqual(
        sorted(oraclePairLineage(prev, curr, options)),
      );
    }
  });

  it("pins the trim:false swap case to the production backbone result", () => {
    const prev = lines([
      ["A", "a"],
      ["B", "b"],
      ["C", "c"],
    ]);
    const curr = lines([
      ["A", "a"],
      ["C", "c"],
      ["B", "b"],
    ]);
    expect(sorted(pairLineage(prev, curr, { trim: false }))).toEqual([[1, 1]]);
    expect(sorted(oraclePairLineage(prev, curr, { trim: false }))).toEqual([[1, 1]]);
  });

  it("sorts pairing entries at most once per pairLineage call (single-sort contract, #480)", () => {
    const prev = lines([
      ["A", "a"],
      ["B", "b"],
      ["C", "c"],
      ["D", "d"],
    ]);
    const curr = lines([
      ["B", "b"],
      ["A", "a"],
      ["C", "c"],
      ["D", "d"],
    ]);
    let result: Map<number, number> | undefined;
    const entrySorts = countEntrySorts(() => {
      result = pairLineage(prev, curr);
    });
    expect(result!.size).toBeGreaterThan(1);
    expect(entrySorts).toBeLessThanOrEqual(1);
    expect(sorted(result!)).toEqual(sorted(oraclePairLineage(prev, curr)));
  });

  it("sorts zero times on monotonic insertion, oracle-identical (#480 shortcut b)", () => {
    const prev = lines([
      ["A", "a"],
      ["B", "b"],
      ["C", "c"],
      ["D", "d"],
    ]);
    const curr = lines([
      ["A", "a"],
      ["X", "x"],
      ["B", "b"],
      ["C", "c"],
      ["Y", "y"],
      ["D", "d"],
    ]);
    let result: Map<number, number> | undefined;
    const entrySorts = countEntrySorts(() => {
      result = pairLineage(prev, curr);
    });
    expect(entrySorts).toBe(0);
    expect(sorted(result!)).toEqual(sorted(oraclePairLineage(prev, curr)));
    expect(result!.size).toBe(prev.length);
  });

  it("matches the oracle on boundary-duplicate, moved-block, edge, homogeneous, and empty cases (#480 shortcuts a/c)", () => {
    const cases: [LineageLine[], LineageLine[]][] = [
      [
        lines([
          ["A", "a"],
          ["A", "a"],
          ["B", "b"],
        ]),
        lines([
          ["A", "a"],
          ["A", "a"],
          ["B", "b"],
        ]),
      ],
      [
        lines([
          ["B", "b"],
          ["A", "a"],
          ["A", "a"],
        ]),
        lines([
          ["X", "x"],
          ["B", "b"],
          ["A", "a"],
          ["A", "a"],
        ]),
      ],
      [
        lines([
          ["A", "a"],
          ["B", "b"],
          ["C", "c"],
          ["D", "d"],
        ]),
        lines([
          ["C", "c"],
          ["D", "d"],
          ["A", "a"],
          ["B", "b"],
        ]),
      ],
      [
        lines([
          ["B", "b"],
          ["C", "c"],
        ]),
        lines([
          ["A", "a"],
          ["B", "b"],
          ["C", "c"],
          ["D", "d"],
        ]),
      ],
      [
        lines([
          ["A", "a"],
          ["B", "b"],
          ["C", "c"],
          ["D", "d"],
        ]),
        lines([
          ["B", "b"],
          ["C", "c"],
        ]),
      ],
      [
        lines([
          ["A", "a"],
          ["}", "}"],
          ["}", "}"],
          ["B", "b"],
        ]),
        lines([
          ["A", "a"],
          ["}", "}"],
          ["}", "}"],
          ["}", "}"],
          ["B", "b"],
        ]),
      ],
      [
        lines([
          ["A", "a"],
          ["}", "}"],
          ["}", "}"],
          ["}", "}"],
          ["B", "b"],
        ]),
        lines([
          ["A", "a"],
          ["}", "}"],
          ["B", "b"],
        ]),
      ],
      [lines([]), lines([])],
      [lines([]), lines([["A", "a"]])],
      [lines([["A", "a"]]), lines([])],
      [
        lines([
          ["A", "a"],
          ["B", "b"],
        ]),
        lines([
          ["A", "a"],
          ["X", "x"],
          ["B", "b"],
        ]),
      ],
    ];
    for (const [prev, curr] of cases) {
      expect(sorted(pairLineage(prev, curr))).toEqual(sorted(oraclePairLineage(prev, curr)));
      expect(sorted(pairLineage(prev, curr, { trim: false }))).toEqual(
        sorted(oraclePairLineage(prev, curr, { trim: false })),
      );
    }
  });

  it("pairLineageCurrDigests (typed arrays) equals pairLineage on the same digests", () => {
    const canonCode = new Map<string, number>();
    const rawCode = new Map<string, number>();
    const code = (map: Map<string, number>, key: string): number => {
      const existing = map.get(key);
      if (existing !== undefined) return existing;
      const next = map.size + 1;
      map.set(key, next);
      return next;
    };
    const prevSpecs: (readonly [string, string])[] = [
      ["A", "a"],
      ["B", "b"],
      ["B", "b"],
      ["C", "c"],
    ];
    const currSpecs: (readonly [string, string])[] = [
      ["B", "b"],
      ["B", "b"],
      ["C", "c2"],
      ["A", "a"],
    ];
    const prev = lines(prevSpecs);
    const curr = lines(currSpecs);
    const currCanon = new Uint32Array(currSpecs.map(([c]) => code(canonCode, c)));
    const currRaw = new Uint32Array(currSpecs.map(([, r]) => code(rawCode, r)));
    const prevNumeric = prevSpecs.map(([c, r]) => ({
      canonHash: code(canonCode, c),
      rawHash: code(rawCode, r),
    }));
    expect(sorted(pairLineageCurrDigests(prevNumeric, currCanon, currRaw))).toEqual(
      sorted(pairLineage(prev, curr)),
    );
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — legacy null raw reads as absent on the prev side.
    const legacyPrev = prevSpecs.map(([c], i) =>
      i === 0 ? { canonHash: code(canonCode, c), rawHash: null } : prevNumeric[i]!,
    );
    expect(sorted(pairLineageCurrDigests(legacyPrev, currCanon, currRaw))).toEqual(
      sorted(
        pairLineage(
          lines(prevSpecs.map(([c, r], i) => [c, i === 0 ? undefined : r] as const)),
          curr,
        ),
      ),
    );
  });
});
