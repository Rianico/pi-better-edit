/**
 * Scaled recursive patience pairing (spec §5.2). Four phases, all fail-closed — an ambiguous interval
 * pairs nothing rather than guessing coordinates:
 *   1. locally unique canon anchors become candidate pins (`findUniquePins`);
 *   2. their minimal-displacement LIS backbone (`findStablePinBackbone`, two-pass DP over patience-sorted
 *      ranks) is the unconditional intersection of every maximum-length, minimum-Δ subsequence;
 *   3. pinless rigid runs with identical canon sequences zip pairwise (Probe N);
 *   4. bounded leaf intervals align on a unique LCS embedding only: a pairing is emitted when it
 *      lies on every maximal traceback path, so several optimal pairings stay UNPAIRED / RETIRED.
 * `prevLines`/`currLines` are contiguous ascending 1-based, so index + 1 = line; an empty backbone
 * falls through to leaves and no bound recurses on itself, so the scan budget cannot starve.
 */

/** A canonical digest is numeric uint32 on the packed hot path; string digests remain accepted by tests. */
type LineDigest = string | number;

export interface LineDescriptor {
  lineNumber: number;
  canonHash: LineDigest;
}

/**
 * One line's pairing evidence: `canonHash` for the engine, `rawHash` for homogeneous-run carry. A
 * `rawHash` is absent on a legacy (pre-#344) lineage row, where the canon alone cannot prove the run's
 * one spelling — the carry gate then fails closed rather than carrying on no evidence.
 */
export interface LineageLine extends LineDescriptor {
  rawHash?: LineDigest | undefined;
}

export interface AnchorPin {
  prevLine: number;
  currLine: number;
}

export interface PairingOptions {
  /**
   * Production callers omit this so the dynamic `MAX(100000, 4*(prev+curr))` guard applies; tests
   * inject a tiny budget to prove the guard halts alignment instead of silently recursing past it.
   *
   * Bounds the `pairSnapshots` engine only. `pairLineage`'s homogeneous-run carry runs after the
   * engine, is O(n) over byte-identical runs, and is neither charged against nor halved by this
   * budget — an exhausted budget leaves those gaps to the ordinal carry, not to retirement.
   */
  scanBudget?: number;
  /**
   * Whether to zip the unchanged, provably-forced prefix/suffix before the engine runs (default
   * `true`; see docs/.archive_adrs/0044-pairing-skips-forced-unchanged-boundary.md). Diagnostic/test seam: the differential corpus in
   * `test/hashline/patience-pairing.test.ts` compares this path against the full scan, which is
   * how the shortcut's result-equivalence is pinned.
   */
  trim?: boolean;
}

interface LcsAlignment {
  /** True only when the interval has exactly one maximum pairing, i.e. every optimal pair is forced. */
  isUnique: boolean;
  pairs: [number, number][];
}

const MAX_LEAF_LINES = 2000;
const MAX_LEAF_CELLS = 4_000_000;
const MIN_SCAN_BUDGET = 100_000;
const BUDGET_LINES_FACTOR = 4;
const MAXIMAL_PAIRING_CAP = 2;

/** Dynamic scan budget: `MAX(100000, 4 * (prevLines + currLines))` (spec §5.1/§5.2). */
export function pairingScanBudget(prevCount: number, currCount: number): number {
  return Math.max(MIN_SCAN_BUDGET, BUDGET_LINES_FACTOR * (prevCount + currCount));
}

/**
 * The unchanged boundary runs whose pairs are FORCED, so they may be zipped without the engine
 * (docs/.archive_adrs/0044-pairing-skips-forced-unchanged-boundary.md).
 *
 * WHY uniqueness is the safety condition: a canon that occurs exactly once in `prevLines` and
 * exactly once in `currLines` must be paired by every maximum-length alignment — skipping it would
 * leave a strictly longer alignment available — so pairing it positionally cannot change any other
 * line's pairing. A duplicated canon stops the run at that line: which copy survived is exactly
 * what the engine's backbone/rigid-run/leaf handling exists to decide, and the shortcut must never
 * guess it. `prefix + suffix` never exceeds the shorter length, so the runs cannot overlap.
 */
/**
 * Zero-allocation canon access over one side (#454): the engine reads digests through
 * `canonAt`/`rawAt` instead of materializing per-line descriptor objects, so a caller
 * holding parallel typed arrays (the allocator's curr digests) pairs without allocating
 * one `{lineNumber, canonHash, rawHash}` object per line. Index-based: line `i + 1` is
 * slot `i`, the contiguous-ascending contract the header already states.
 */
interface LineCanonAccess {
  readonly length: number;
  canonAt(index: number): LineDigest;
  rawAt(index: number): LineDigest | undefined;
}

/** Structural prev-side rows the lineage entry accepts (raw may be legacy `null`). */
export interface LineageDigestRow {
  canonHash: LineDigest;
  rawHash?: LineDigest | null | undefined;
}

function accessOf(lines: readonly LineageLine[]): LineCanonAccess {
  return {
    length: lines.length,
    canonAt: (index) => lines[index]!.canonHash,
    rawAt: (index) => lines[index]!.rawHash,
  };
}

/** Full-side canon frequencies, built once and reused by the boundary trim and pins. */
function canonCountsOf(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
): { prevCounts: Map<LineDigest, number>; currCounts: Map<LineDigest, number> } {
  const prevCounts = new Map<LineDigest, number>();
  for (let i = 0; i < prev.length; i++) {
    const key = prev.canonAt(i);
    prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
  }
  const currCounts = new Map<LineDigest, number>();
  for (let i = 0; i < curr.length; i++) {
    const key = curr.canonAt(i);
    currCounts.set(key, (currCounts.get(key) ?? 0) + 1);
  }
  return { prevCounts, currCounts };
}

function duplicateCanonsOf(access: LineCanonAccess): Set<LineDigest> {
  const seen = new Set<LineDigest>();
  const duplicates = new Set<LineDigest>();
  for (let i = 0; i < access.length; i++) {
    const key = access.canonAt(i);
    if (seen.has(key)) duplicates.add(key);
    else seen.add(key);
  }
  return duplicates;
}

function hasBoundaryMatch(prev: LineCanonAccess, curr: LineCanonAccess): boolean {
  if (prev.length === 0 || curr.length === 0) return false;
  return (
    prev.canonAt(0) === curr.canonAt(0) ||
    prev.canonAt(prev.length - 1) === curr.canonAt(curr.length - 1)
  );
}

function forcedBoundaryRun(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
  prevDuplicates: ReadonlySet<LineDigest>,
  currDuplicates: ReadonlySet<LineDigest>,
): { prefix: number; suffix: number } {
  const limit = Math.min(prev.length, curr.length);
  if (limit === 0) return { prefix: 0, suffix: 0 };
  const forced = (canonHash: LineDigest): boolean =>
    !prevDuplicates.has(canonHash) && !currDuplicates.has(canonHash);

  let prefix = 0;
  while (prefix < limit) {
    const canonHash = prev.canonAt(prefix);
    if (canonHash !== curr.canonAt(prefix)) break;
    if (!forced(canonHash)) break;
    prefix++;
  }
  let suffix = 0;
  while (suffix < limit - prefix) {
    const canonHash = prev.canonAt(prev.length - 1 - suffix);
    if (canonHash !== curr.canonAt(curr.length - 1 - suffix)) break;
    if (!forced(canonHash)) break;
    suffix++;
  }
  return { prefix, suffix };
}
/** First index whose value is `>= target` in an ascending array. */
function lowerBound(values: number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface WeightedPin {
  prevLine: number;
  currLine: number;
  displacement: number;
}

class RankDisplacementIndex {
  private readonly sorted: number[];
  private readonly tree: Float64Array;

  constructor(values: number[]) {
    this.sorted = [...new Set(values)].sort((a, b) => a - b);
    this.tree = new Float64Array(this.sorted.length + 1);
    this.tree.fill(Infinity);
  }

  queryBelow(value: number): number {
    let idx = lowerBound(this.sorted, value);
    let best = Infinity;
    while (idx > 0) {
      const candidate = this.tree[idx]!;
      if (candidate < best) best = candidate;
      idx -= idx & -idx;
    }
    return best;
  }

  update(value: number, candidate: number): void {
    let idx = lowerBound(this.sorted, value) + 1;
    const size = this.sorted.length;
    while (idx <= size) {
      if (candidate < this.tree[idx]!) this.tree[idx] = candidate;
      idx += idx & -idx;
    }
  }
}

/**
 * Forward pass of the ∩LIS_minΔ DP (spec §3.4.3): for every pin, the length of the longest
 * strictly increasing `currLine` subsequence ending at it and the minimum total `|prevLine -
 * currLine|` displacement among those. Patience sorting fixes the lengths; per-rank Fenwick
 * indexes carry the displacement minima.
 */
function computeLengthAndMinDisplacement(pins: WeightedPin[]): {
  lengths: number[];
  displacements: number[];
} {
  const count = pins.length;
  const lengths: number[] = Array.from({ length: count }, () => 0);
  const displacements: number[] = Array.from({ length: count }, () => 0);
  if (count === 0) return { lengths, displacements };

  const tails: number[] = [];
  for (let i = 0; i < count; i++) {
    const currLine = pins[i]!.currLine;
    const slot = lowerBound(tails, currLine);
    lengths[i] = slot + 1;
    if (slot === tails.length) tails.push(currLine);
    else tails[slot] = currLine;
  }

  const rankValues: number[][] = Array.from({ length: tails.length }, () => []);
  for (let i = 0; i < count; i++) rankValues[lengths[i]! - 1]!.push(pins[i]!.currLine);
  const indexes = rankValues.map((values) => new RankDisplacementIndex(values));

  for (let i = 0; i < count; i++) {
    const pin = pins[i]!;
    const rank = lengths[i]!;
    let shortest = pin.displacement;
    if (rank > 1) {
      const predecessor = indexes[rank - 2]!.queryBelow(pin.currLine);
      if (predecessor !== Infinity) shortest += predecessor;
    }
    displacements[i] = shortest;
    indexes[rank - 1]!.update(pin.currLine, shortest);
  }

  return { lengths, displacements };
}

function pinDisplacement(pin: AnchorPin): number {
  return Math.abs(pin.prevLine - pin.currLine);
}

/**
 * Candidate Anchor Pins: a canon that occurs exactly once in `prev[pStart..pEnd]` and
 * exactly once in `curr[cStart..cEnd]` (spec §3.4.1). Every other line is duplicated or
 * absent on one side, so pairing it would guess.
 */
export function findUniquePins(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
): AnchorPin[] {
  return findUniquePinsAccess(accessOf(prevLines), accessOf(currLines), pStart, pEnd, cStart, cEnd);
}

/**
 * Accessor core of `findUniquePins`. `precomputed` carries full-side frequencies built
 * once by the pairing core (#454); the caller passes it only when the interval IS the
 * whole side, so interval-local uniqueness stays exact. Subintervals recompute.
 */
function findUniquePinsAccess(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
  precomputed?: { prevCounts: Map<LineDigest, number>; currCounts: Map<LineDigest, number> },
): AnchorPin[] {
  const prevCounts = precomputed?.prevCounts ?? new Map<LineDigest, number>();
  if (precomputed === undefined) {
    for (let p = pStart; p <= pEnd; p++) {
      const key = prev.canonAt(p - 1);
      prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
    }
  }
  const currCounts = precomputed?.currCounts ?? new Map<LineDigest, number>();
  const currPositions = new Map<LineDigest, number>();
  for (let c = cStart; c <= cEnd; c++) {
    const key = curr.canonAt(c - 1);
    if (precomputed === undefined) currCounts.set(key, (currCounts.get(key) ?? 0) + 1);
    currPositions.set(key, c);
  }
  const pins: AnchorPin[] = [];
  for (let p = pStart; p <= pEnd; p++) {
    const key = prev.canonAt(p - 1);
    if (prevCounts.get(key) !== 1 || currCounts.get(key) !== 1) continue;
    const currLine = currPositions.get(key);
    if (currLine === undefined) continue;
    pins.push({ prevLine: p, currLine });
  }
  return pins;
}

/**
 * Unconditional intersection of every maximum-length, minimum-displacement increasing
 * subsequence of `pins` (spec §3.4.3). Pins arrive sorted by ascending `prevLine`; the
 * backward pass mirrors the forward pass over negated `currLine` coordinates.
 *
 * A pin belongs to the intersection iff it lies on a minimal-displacement LIS *and* no
 * other minimal-displacement pin shares its rank — otherwise a competing optimal
 * subsequence could bypass it.
 */
export function findStablePinBackbone(pins: AnchorPin[]): AnchorPin[] {
  const count = pins.length;
  if (count === 0) return [];

  const weighted: WeightedPin[] = pins.map((pin) => ({
    prevLine: pin.prevLine,
    currLine: pin.currLine,
    displacement: pinDisplacement(pin),
  }));
  const forward = computeLengthAndMinDisplacement(weighted);

  const reversed: WeightedPin[] = weighted
    .map((pin) => ({
      prevLine: pin.prevLine,
      currLine: -pin.currLine,
      displacement: pin.displacement,
    }))
    .reverse();
  const backward = computeLengthAndMinDisplacement(reversed);

  const lengths = forward.lengths;
  const displacements = forward.displacements;
  const suffixLengths: number[] = Array.from({ length: count }, () => 0);
  const suffixDisplacements: number[] = Array.from({ length: count }, () => 0);
  for (let i = 0; i < count; i++) {
    const j = count - 1 - i;
    suffixLengths[i] = backward.lengths[j]!;
    suffixDisplacements[i] = backward.displacements[j]!;
  }

  let bestLength = 0;
  for (let i = 0; i < count; i++) if (lengths[i]! > bestLength) bestLength = lengths[i]!;

  let bestDisplacement = Infinity;
  for (let i = 0; i < count; i++) {
    if (lengths[i]! + suffixLengths[i]! - 1 !== bestLength) continue;
    const total = displacements[i]! + suffixDisplacements[i]! - weighted[i]!.displacement;
    if (total < bestDisplacement) bestDisplacement = total;
  }

  const optimalAtRank = new Map<number, number>();
  const optimal: boolean[] = Array.from({ length: count }, () => false);
  for (let i = 0; i < count; i++) {
    if (lengths[i]! + suffixLengths[i]! - 1 !== bestLength) continue;
    const total = displacements[i]! + suffixDisplacements[i]! - weighted[i]!.displacement;
    if (total !== bestDisplacement) continue;
    optimal[i] = true;
    const rank = lengths[i]!;
    optimalAtRank.set(rank, (optimalAtRank.get(rank) ?? 0) + 1);
  }

  const stable: AnchorPin[] = [];
  for (let i = 0; i < count; i++) {
    if (!optimal[i]) continue;
    if (optimalAtRank.get(lengths[i]!) !== 1) continue;
    stable.push(pins[i]!);
  }
  return stable;
}

/**
 * Bounded leaf alignment (spec §3.4.4). Uniqueness is **embedding-level**: a pairing survives only
 * when it lies on every maximal traceback path; an interval with more than one maximum pairing
 * pairs nothing (its lines stay UNPAIRED / RETIRED).
 *
 * `pairingCount` is the exact number of maximum pairings (embeddings) of the optimal LCS in the
 * sub-interval, capped at 2 so the decision stays polynomial; it counts neither distinct canon
 * strings nor DP orderings. The recurrence is a first-pair decomposition whose overlap is
 * subtracted so each pairing counts once; the cap is applied after that subtraction, and since
 * `|A ∪ B| == 1` forces `A` and `B` to be the same singleton, the `=== 1` test that drives
 * `isUnique` stays exact under the cap.
 */
export function computeLCSPaths(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
): LcsAlignment {
  return computeLCSPathsAccess(
    accessOf(prevLines),
    accessOf(currLines),
    pStart,
    pEnd,
    cStart,
    cEnd,
  );
}

function computeLCSPathsAccess(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
  pStart: number,
  pEnd: number,
  cStart: number,
  cEnd: number,
): LcsAlignment {
  const pCount = pEnd - pStart + 1;
  const cCount = cEnd - cStart + 1;
  const stride = cCount + 1;
  const suffix = new Int32Array((pCount + 1) * stride);
  const pairingCount = new Int32Array((pCount + 1) * stride);

  for (let i = pCount - 1; i >= 0; i--) {
    const pKey = prev.canonAt(pStart - 1 + i);
    const row = i * stride;
    const nextRow = row + stride;
    for (let j = cCount - 1; j >= 0; j--) {
      const cKey = curr.canonAt(cStart - 1 + j);
      const diagonal = suffix[nextRow + j + 1]!;
      suffix[row + j] =
        pKey === cKey ? diagonal + 1 : Math.max(suffix[nextRow + j]!, suffix[row + j + 1]!);
    }
  }

  for (let i = pCount; i >= 0; i--) {
    for (let j = cCount; j >= 0; j--) {
      const index = i * stride + j;
      if (i === pCount || j === cCount) {
        pairingCount[index] = 1;
        continue;
      }
      const target = suffix[index]!;
      if (target === 0) {
        pairingCount[index] = 1;
        continue;
      }
      const diagonal = suffix[(i + 1) * stride + (j + 1)]!;
      const down = suffix[(i + 1) * stride + j]!;
      const right = suffix[i * stride + (j + 1)]!;
      const diagonalCount = pairingCount[(i + 1) * stride + (j + 1)]!;
      let total = 0;
      if (down === target) total += pairingCount[(i + 1) * stride + j]!;
      if (right === target) total += pairingCount[i * stride + (j + 1)]!;
      if (diagonal === target) total -= diagonalCount;
      const pKey = prev.canonAt(pStart - 1 + i);
      const cKey = curr.canonAt(cStart - 1 + j);
      if (pKey === cKey && diagonal + 1 === target) total += diagonalCount;
      pairingCount[index] = total > MAXIMAL_PAIRING_CAP ? MAXIMAL_PAIRING_CAP : total;
    }
  }

  const isUnique = pairingCount[0] === 1;
  const pairs: [number, number][] = [];
  if (isUnique) {
    let i = 0;
    let j = 0;
    while (i < pCount && j < cCount) {
      const target = suffix[i * stride + j]!;
      if (target === 0) break;
      const diagonal = suffix[(i + 1) * stride + (j + 1)]!;
      const pKey = prev.canonAt(pStart - 1 + i);
      const cKey = curr.canonAt(cStart - 1 + j);
      if (pKey === cKey && diagonal + 1 === target) {
        pairs.push([pStart + i, cStart + j]);
        i++;
        j++;
        continue;
      }
      if (diagonal === target) {
        i++;
        j++;
        continue;
      }
      if (suffix[(i + 1) * stride + j] === target) {
        i++;
        continue;
      }
      j++;
    }
  }

  return { isUnique, pairs };
}

/**
 * Fail-closed monotonicity assertion (spec §3.8): paired coordinates must be strictly
 * increasing in both snapshots, so a later previous line can never map to an earlier
 * current line.
 */
export function assertMonotonicPairing(pairing: Map<number, number>): void {
  const sorted = [...pairing.entries()].sort((a, b) => a[0] - b[0]);
  let lastCurr = 0;
  for (const [prev, curr] of sorted) {
    if (curr <= lastCurr) {
      throw new Error(`Pairing monotonicity violation: ${prev} -> ${curr} <= ${lastCurr}`);
    }
    lastCurr = curr;
  }
}

/**
 * Pair previous snapshot lines to current snapshot lines (spec §5.2), returning
 * `prevLineNumber -> currLineNumber`. Unpaired lines are omitted, which retires their
 * `line_id`s fail-closed downstream.
 */
export function pairSnapshots(
  prevLines: readonly LineDescriptor[],
  currLines: readonly LineDescriptor[],
  options?: PairingOptions,
): Map<number, number> {
  const pairing = pairSnapshotsAccess(accessOf(prevLines), accessOf(currLines), options);
  assertMonotonicPairing(pairing);
  return pairing;
}

type CanonCounts = ReturnType<typeof canonCountsOf>;

function pairSnapshotsAccess(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
  options?: PairingOptions,
): Map<number, number> {
  const pairing = new Map<number, number>();
  // Ref: docs/.archive_adrs/0044-pairing-skips-forced-unchanged-boundary.md — full-side frequencies built lazily only when the whole-interval engine run reuses them; the trimmed boundary consumes duplicate sets instead.
  let fullCounts: CanonCounts | undefined;
  const getFullCounts = (): CanonCounts => {
    fullCounts ??= canonCountsOf(prev, curr);
    return fullCounts;
  };
  let scanBudget = options?.scanBudget ?? pairingScanBudget(prev.length, curr.length);

  function alignRecursive(
    pStart: number,
    pEnd: number,
    cStart: number,
    cEnd: number,
    reuseCounts?: CanonCounts,
  ): void {
    if (pStart > pEnd || cStart > cEnd) return;

    const intervalLength = pEnd - pStart + 1 + (cEnd - cStart + 1);
    if (scanBudget < intervalLength) return;
    scanBudget -= intervalLength;

    const candidatePins = findUniquePinsAccess(prev, curr, pStart, pEnd, cStart, cEnd, reuseCounts);
    if (candidatePins.length > 0) {
      const stablePins = findStablePinBackbone(candidatePins);
      if (stablePins.length > 0) {
        let pCursor = pStart;
        let cCursor = cStart;
        for (const pin of stablePins) {
          alignRecursive(pCursor, pin.prevLine - 1, cCursor, pin.currLine - 1);
          pairing.set(pin.prevLine, pin.currLine);
          pCursor = pin.prevLine + 1;
          cCursor = pin.currLine + 1;
        }
        alignRecursive(pCursor, pEnd, cCursor, cEnd);
        return;
      }
    }

    const pCount = pEnd - pStart + 1;
    const cCount = cEnd - cStart + 1;

    if (pCount === cCount) {
      let identical = true;
      for (let i = 0; i < pCount; i++) {
        if (prev.canonAt(pStart - 1 + i) !== curr.canonAt(cStart - 1 + i)) {
          identical = false;
          break;
        }
      }
      if (identical) {
        for (let i = 0; i < pCount; i++) pairing.set(pStart + i, cStart + i);
        return;
      }
    }

    if (pCount > MAX_LEAF_LINES || cCount > MAX_LEAF_LINES || pCount * cCount > MAX_LEAF_CELLS) {
      return;
    }

    const lcs = computeLCSPathsAccess(prev, curr, pStart, pEnd, cStart, cEnd);
    if (lcs.isUnique) {
      for (const [prevLine, currLine] of lcs.pairs) pairing.set(prevLine, currLine);
    }
  }

  const boundaries =
    options?.trim === false || !hasBoundaryMatch(prev, curr)
      ? { prefix: 0, suffix: 0 }
      : forcedBoundaryRun(prev, curr, duplicateCanonsOf(prev), duplicateCanonsOf(curr));
  if (boundaries.prefix === 0 && boundaries.suffix === 0) {
    alignRecursive(1, prev.length, 1, curr.length, getFullCounts());
  } else {
    // Ref: docs/.archive_adrs/0044-pairing-skips-forced-unchanged-boundary.md
    const fullLength = prev.length + curr.length;
    if (scanBudget < fullLength) return pairing;
    scanBudget -= fullLength;
    for (let line = 1; line <= boundaries.prefix; line++) pairing.set(line, line);
    const pEnd = prev.length - boundaries.suffix;
    const cEnd = curr.length - boundaries.suffix;
    alignRecursive(boundaries.prefix + 1, pEnd, boundaries.prefix + 1, cEnd);
    for (let offset = 1; offset <= boundaries.suffix; offset++) {
      pairing.set(pEnd + offset, cEnd + offset);
    }
  }
  return pairing;
}

/**
 * The gaps `pairSnapshots` leaves UNPAIRED when each side is one contiguous raw-uniform run. No unique pin
 * exists inside such a run, so the ordinal is the only reading left: the k-th copy answers the k-th copy,
 * a current tail allocates fresh, and prior overflow retires. Sole owner of that rule for BOTH callers —
 * anchor alignment and `line_id` inheritance — so the two cannot drift apart.
 *
 * Fail-closed gates: the CURRENT gap is raw-uniform by digest, and every PRIOR row of the gap carries the
 * run's canon AND its raw digest. The canon folds edge whitespace, so only the raw digest separates
 * `"    }"` from `"  }"`; an absent digest (a legacy row, or a caller with no raw evidence) is no
 * evidence, so the gap is skipped. Pairs are added in order, so monotonicity still holds.
 */
function assertMonotonicEntries(sorted: readonly (readonly [number, number])[]): void {
  let lastCurr = 0;
  for (const [prev, curr] of sorted) {
    if (curr <= lastCurr) {
      throw new Error(`Pairing monotonicity violation: ${prev} -> ${curr} <= ${lastCurr}`);
    }
    lastCurr = curr;
  }
}

function carryHomogeneousRuns(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
  pairing: Map<number, number>,
  sortedEntries: Iterable<readonly [number, number]>,
): void {
  const bounds: AnchorPin[] = [{ prevLine: 0, currLine: 0 }];
  for (const [prevLine, currLine] of sortedEntries) bounds.push({ prevLine, currLine });
  bounds.push({ prevLine: prev.length + 1, currLine: curr.length + 1 });

  let lastPrev = 0;
  let lastCurr = 0;
  for (let i = 1; i < bounds.length; i++) {
    const lower = bounds[i - 1]!;
    const upper = bounds[i]!;
    const pStart = lower.prevLine + 1;
    const pEnd = upper.prevLine - 1;
    const cStart = lower.currLine + 1;
    const cEnd = upper.currLine - 1;
    if (pStart <= pEnd && cStart <= cEnd) {
      const runRaw = curr.rawAt(cStart - 1);
      if (runRaw !== undefined) {
        const runCanon = curr.canonAt(cStart - 1);
        let currentUniform = true;
        for (let c = cStart + 1; c <= cEnd; c++) {
          if (curr.rawAt(c - 1) !== runRaw) {
            currentUniform = false;
            break;
          }
        }
        if (currentUniform) {
          let carried = 0;
          let priorUniform = true;
          for (let p = pStart; p <= pEnd; p++) {
            if (prev.canonAt(p - 1) !== runCanon || prev.rawAt(p - 1) !== runRaw) {
              priorUniform = false;
              break;
            }
            carried++;
          }
          if (priorUniform) {
            const carry = Math.min(carried, cEnd - cStart + 1);
            for (let j = 0; j < carry; j++) {
              const carriedPrev = pStart + j;
              const carriedCurr = cStart + j;
              if (carriedPrev <= lastPrev || carriedCurr <= lastCurr) {
                throw new Error(
                  `Pairing monotonicity violation: ${carriedPrev} -> ${carriedCurr} <= ${lastCurr}`,
                );
              }
              pairing.set(carriedPrev, carriedCurr);
              lastPrev = carriedPrev;
              lastCurr = carriedCurr;
            }
          }
        }
      }
    }
    if (upper.prevLine <= lastPrev || upper.currLine <= lastCurr) {
      throw new Error(
        `Pairing monotonicity violation: ${upper.prevLine} -> ${upper.currLine} <= ${lastCurr}`,
      );
    }
    lastPrev = upper.prevLine;
    lastCurr = upper.currLine;
  }
}

/**
 * Pair a prior lineage against fresh lines: pin-bounded engine first, then homogeneous-run
 * ordinal carry for gaps it leaves UNPAIRED. Anchor assignment and `line_id` inheritance both
 * call here, so a shrink/growth resolves alike with or without an intervening re-mint.
 *
 * Zero-or-one-sort contract (#454, #480): one insertion-order pass proves strict increase
 * (assertion; the pairing iterator feeds the carry — no entry array) or falls back to the
 * single sorted assert+carry pass; the carry re-validates merged order while walking bounds.
 */
export function pairLineage(
  prev: readonly LineageLine[],
  curr: readonly LineageLine[],
  options?: PairingOptions,
): Map<number, number> {
  return pairLineageAccess(accessOf(prev), accessOf(curr), options);
}

/**
 * `pairLineage` for a caller already holding parallel curr digest arrays (#454):
 * prev rows are read structurally (legacy `rawHash: null` reads as absent) and curr
 * lines are never materialized as descriptor objects.
 */
export function pairLineageCurrDigests(
  prev: readonly LineageDigestRow[],
  currCanon: Uint32Array,
  currRaw: Uint32Array,
  options?: PairingOptions,
): Map<number, number> {
  return pairLineageAccess(
    {
      length: prev.length,
      canonAt: (index) => prev[index]!.canonHash,
      rawAt: (index) => prev[index]!.rawHash ?? undefined,
    },
    {
      length: currCanon.length,
      canonAt: (index) => currCanon[index]!,
      rawAt: (index) => currRaw[index]!,
    },
    options,
  );
}

function pairLineageAccess(
  prev: LineCanonAccess,
  curr: LineCanonAccess,
  options?: PairingOptions,
): Map<number, number> {
  const pairing = pairSnapshotsAccess(prev, curr, options);
  let monotonic = true;
  let lastPrev = 0;
  let lastCurr = 0;
  for (const [prevLine, currLine] of pairing.entries()) {
    if (prevLine <= lastPrev || currLine <= lastCurr) {
      monotonic = false;
      break;
    }
    lastPrev = prevLine;
    lastCurr = currLine;
  }
  if (!monotonic) {
    const sortedEntries = [...pairing.entries()].sort((a, b) => a[0] - b[0]);
    assertMonotonicEntries(sortedEntries);
    if (pairing.size !== prev.length) carryHomogeneousRuns(prev, curr, pairing, sortedEntries);
  } else if (pairing.size !== prev.length) {
    carryHomogeneousRuns(prev, curr, pairing, pairing.entries());
  }
  return pairing;
}
