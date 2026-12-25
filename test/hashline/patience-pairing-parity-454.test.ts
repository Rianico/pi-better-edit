/**
 * #454 differential parity: `pairLineage` (single-sort accessor core) must produce
 * byte-identical pairings to the pre-change sequence — `pairSnapshots` (with its own
 * assert) → homogeneous carry → assert again. The oracle below re-implements that
 * former carry verbatim-semantically on top of the public `pairSnapshots`; the only
 * shared surface is the engine under test in both arms, while the changed parts
 * (sort collapse, counts reuse, typed-array curr access) are exactly what differs.
 */
import { describe, expect, it } from "vitest";
import {
  pairLineage,
  pairLineageCurrDigests,
  pairSnapshots,
  type LineageLine,
} from "../../src/hashline/patience-pairing.js";

function oraclePairLineage(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
): Map<number, number> {
  const pairing = pairSnapshots(prev, curr);
  // Ref: docs/spec/content-addressed-line-identity-mvcc.md — former carryHomogeneousRuns, restated from its fail-closed gates.
  const bounds: [number, number][] = [[0, 0]];
  for (const [p, c] of [...pairing.entries()].sort((a, b) => a[0] - b[0])) bounds.push([p, c]);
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
    let uniform = true;
    for (let c = cStart + 1; c <= cEnd; c++) {
      if (curr[c - 1]!.rawHash !== first.rawHash) uniform = false;
    }
    if (!uniform) continue;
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

function sorted(map: Map<number, number>): [number, number][] {
  return [...map.entries()].sort((a, b) => a[0] - b[0]);
}

function lines(specs: readonly (readonly [string, string | undefined])[]): LineageLine[] {
  return specs.map(([canonHash, rawHash], i) => ({ lineNumber: i + 1, canonHash, rawHash }));
}

describe("pairLineage parity (#454)", () => {
  it("matches the pre-change oracle across an exhaustive small corpus", () => {
    const alphabet: readonly (readonly [string, string])[] = [
      ["A", "a"],
      ["B", "b"],
    ];
    const sequences: (readonly [string, string])[][] = [[]];
    for (let len = 1; len <= 4; len++) {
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
      }
    }
  });

  it("matches the oracle across seeded randomized corpora (raw variants + legacy rows)", () => {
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
      const expected =
        options === undefined
          ? oraclePairLineage(prev, curr)
          : (() => {
              const p = pairSnapshots(prev, curr, options);
              // Ref: docs/spec/content-addressed-line-identity-mvcc.md — oracle carry over the optioned engine result.
              const bounds: [number, number][] = [[0, 0]];
              for (const [pp, cc] of [...p.entries()].sort((a, b) => a[0] - b[0]))
                bounds.push([pp, cc]);
              bounds.push([prev.length + 1, curr.length + 1]);
              for (let i = 1; i < bounds.length; i++) {
                const [lp, lc] = bounds[i - 1]!;
                const [up, uc] = bounds[i]!;
                const pStart = lp + 1,
                  pEnd = up - 1,
                  cStart = lc + 1,
                  cEnd = uc - 1;
                if (pStart > pEnd || cStart > cEnd) continue;
                const first = curr[cStart - 1]!;
                if (first.rawHash === undefined) continue;
                let uniform = true;
                for (let c = cStart + 1; c <= cEnd; c++)
                  if (curr[c - 1]!.rawHash !== first.rawHash) uniform = false;
                if (!uniform) continue;
                let carried = 0;
                let priorUniform = true;
                for (let pp = pStart; pp <= pEnd; pp++) {
                  const row = prev[pp - 1];
                  if (
                    row === undefined ||
                    row.canonHash !== first.canonHash ||
                    row.rawHash !== first.rawHash
                  ) {
                    priorUniform = false;
                    break;
                  }
                  carried++;
                }
                if (!priorUniform) continue;
                for (let j = 0; j < Math.min(carried, cEnd - cStart + 1); j++)
                  p.set(pStart + j, cStart + j);
              }
              return p;
            })();
      expect(sorted(pairLineage(prev, curr, options))).toEqual(sorted(expected));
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
