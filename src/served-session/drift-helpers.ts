/**
 * Maps a drifted served index to its current-file position using an ascending list of served
 * positions whose anchors survive in the current file. Exact equivalent of
 * `currentPositionOfDrifted` when `survivingPositions` is every served index whose hash the result
 * holds: the nearest surviving position below wins, then the nearest above, then `servedIndex +
 * delta`. Binary-searches the precomputed list so a sparse mirror never rescans the whole served
 * array per drifted row.
 */
export function currentPositionOfDriftedFromPositions(
  served: readonly (string | null)[],
  survivingPositions: readonly number[],
  currentPositionOf: (hash: string) => number,
  servedIndex: number,
  delta: number,
): number {
  let lo = 0;
  let hi = survivingPositions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (survivingPositions[mid]! < servedIndex) lo = mid + 1;
    else hi = mid;
  }
  const below = lo > 0 ? survivingPositions[lo - 1]! : undefined;
  if (below !== undefined) return currentPositionOf(served[below]!) + 1;
  let aboveIndex = lo;
  if (aboveIndex < survivingPositions.length && survivingPositions[aboveIndex] === servedIndex)
    aboveIndex++;
  const above =
    aboveIndex < survivingPositions.length ? survivingPositions[aboveIndex]! : undefined;
  if (above !== undefined) return currentPositionOf(served[above]!) - 1;
  // Ref: docs/.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md
  return servedIndex + delta;
}

export function currentPositionOfDrifted(
  served: (string | null)[],
  currentPositions: Map<string, number>,
  surviving: Set<string>,
  servedIndex: number,
  delta: number,
): number {
  const survivingPositions: number[] = [];
  for (let p = 0; p < served.length; p++) {
    const hash = served[p]!;
    if (hash !== null && surviving.has(hash)) survivingPositions.push(p);
  }
  return currentPositionOfDriftedFromPositions(
    served,
    survivingPositions,
    (hash) => currentPositions.get(hash)!,
    servedIndex,
    delta,
  );
}
