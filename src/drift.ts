import { SERVED_ROWS_CAP } from "./constants.js";
import { DomainError } from "./domain-errors.js";
import {
  type ServedRow,
  fmtServedRows,
  type ResolvedRange,
  type ServedAnchorEvidence,
} from "./serve-render.js";
import { servedPositionsOf } from "./serve-render.js";
import { canonDigest } from "./hashline/canon-epoch.js";
import { ALPHA, HASH_LEN } from "./hashline/alphabet.js";
import { currentPositionOfDriftedFromPositions } from "./served-session/drift-helpers.js";
import { createSessionHandle } from "./served-session/session.js";
import type { HashStore } from "./hash-store.js";
const DRIFT_NOTICE_HEADING = "[USER] drift:";

/**
 * WHY (CAND-9): the drift-notice episode identity is the drifted line's rebased position in the
 * CURRENT file — not its anchor string. An anchor is a spelling, not an identity: one reported
 * entry for a hash shared by two distinct lines silenced both (duplicate-hash collapse), and a
 * lease rotation renamed the mirror anchor of an already-reported line, spuriously re-noticing it.
 * The session's reported-set keeps storing strings (schema unchanged); this base-62 encoding of
 * the position at the configured width is the KEY VALUE. Positions are bounded by
 * `SERVED_MAX_LINES` (the served admission budget), below the anchor-space ceiling, so the
 * encoding is injective over every reachable position. An out-of-file position keys on "" — never
 * a valid stored entry, always "not yet reported", matching the legacy behavior for unshown drift.
 * Ref: docs/.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md
 */
export function driftEpisodeKey(position: number): string {
  const space = ALPHA.length ** HASH_LEN;
  if (!Number.isInteger(position) || position < 0 || position >= space) return "";
  let idx = position;
  let out = "";
  for (let j = 0; j < HASH_LEN; j++) {
    out = ALPHA[idx % ALPHA.length]! + out;
    idx = Math.floor(idx / ALPHA.length);
  }
  return out;
}

interface DriftRow extends ServedRow {
  content: string;
  drifted: boolean;
}

export interface ComputeDriftInput {
  served: (string | null)[];
  resultHashes: string[];
  resultLines: string[];
  range?: ResolvedRange;
  intervals?: ResolvedRange[];
  /** Episode keys (`driftEpisodeKey`) of already-reported drifted lines — the CAND-9
   * identity rule is stated in that function's docblock. */
  reported: Set<string>;
  cap?: number;
  /** Canon digests parallel to `served`, derived from the served rows' leases; absent or empty
   * preserves legacy hash-equality. */
  servedCanonDigests?: (string | null)[];
  servedEvidence?: ServedAnchorEvidence;
  /** Canon digests parallel to `resultLines`; a provider defers the whole-file canon pass until
   * a missing served row actually needs the rotated-survivor multiset (#422). */
  resultCanonHashes?: Uint32Array | (() => Uint32Array);
}

export interface DriftNoticeResult {
  text: string;
  rows: DriftRow[];
  total: number;
  allAlreadyReported: boolean;
}

/** Direct probes are cheaper than a whole-file lookup table while the sparse mirror holds only a
 * handful of anchors; above this, one result scan builds a map sized to the served mirror. */
const DIRECT_RESULT_PROBE_LIMIT = 16;

interface ResultLookup {
  /** Last index in `resultHashes` for `hash`, or -1 when absent. */
  lastIndex(hash: string): number;
}

/**
 * Membership/position lookup over `resultHashes` shaped by the served mirror, not the result:
 * a sparse mirror probes only its own anchors (and keeps no whole-file map), while a dense mirror
 * scans the result once into a map no larger than the anchors it needs to answer for.
 */
function createResultLookup(input: ComputeDriftInput): ResultLookup {
  const resultHashes = input.resultHashes;
  const servedHashes = new Set<string>();
  for (let p = 0; p < input.served.length; p++) {
    const hash = input.served[p];
    if (hash === null) continue;
    servedHashes.add(hash);
  }
  if (servedHashes.size <= DIRECT_RESULT_PROBE_LIMIT) {
    const probed = new Map<string, number>();
    return {
      lastIndex(hash) {
        let index = probed.get(hash);
        if (index === undefined) {
          index = resultHashes.lastIndexOf(hash);
          probed.set(hash, index);
        }
        return index;
      },
    };
  }
  const present = new Map<string, number>();
  for (let i = 0; i < resultHashes.length; i++) {
    const hash = resultHashes[i]!;
    if (servedHashes.has(hash)) present.set(hash, i);
  }
  return { lastIndex: (hash) => present.get(hash) ?? -1 };
}

function uniqueServedPositionIn(input: ComputeDriftInput, hash: string): number | undefined {
  if (input.servedEvidence !== undefined) {
    return input.servedEvidence.uniqueIndex(hash);
  }
  const positions = servedPositionsOf(input.served, hash);
  return positions.length === 1 ? positions[0] : undefined;
}

function resolveServedRange(input: ComputeDriftInput): {
  rangeFrom: number;
  rangeTo: number;
} {
  const range = input.range;
  if (!range)
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: "computeDrift requires range or intervals",
    });
  const startPos = uniqueServedPositionIn(input, range.startHash);
  const endPos = uniqueServedPositionIn(input, range.endHash);
  let servedStartIdx: number;
  let servedEndIdx: number;
  if (startPos !== undefined && endPos !== undefined) {
    servedStartIdx = startPos;
    servedEndIdx = endPos;
  } else {
    // Ref: docs/.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md
    servedStartIdx = range.startLine - 1;
    servedEndIdx = range.endLine - 1;
  }
  return {
    rangeFrom: Math.min(servedStartIdx, servedEndIdx),
    rangeTo: Math.max(servedStartIdx, servedEndIdx),
  };
}

function resolveIntervals(
  input: ComputeDriftInput,
): Array<{ from: number; to: number; delta: number }> {
  const intervals = input.intervals;
  if (!intervals || intervals.length === 0) {
    const { rangeFrom, rangeTo } = resolveServedRange(input);
    return [{ from: rangeFrom, to: rangeTo, delta: input.range!.delta }];
  }
  return intervals.map((r) => {
    if (r.startLine > r.endLine) {
      return { from: r.startLine - 1, to: r.endLine - 1, delta: r.delta };
    }
    const startPos = uniqueServedPositionIn(input, r.startHash);
    const endPos = uniqueServedPositionIn(input, r.endHash);
    let s: number;
    let e: number;
    if (startPos !== undefined && endPos !== undefined) {
      s = startPos;
      e = endPos;
    } else {
      s = r.startLine - 1;
      e = r.endLine - 1;
    }
    return { from: Math.min(s, e), to: Math.max(s, e), delta: r.delta };
  });
}

function isInIntervals(p: number, ranges: Array<{ from: number; to: number }>): boolean {
  for (const r of ranges) if (p >= r.from && p <= r.to) return true;
  return false;
}

function deltaBefore(
  p: number,
  ranges: Array<{ from: number; to: number; delta: number }>,
): number {
  let d = 0;
  for (const r of ranges) if (r.to < p) d += r.delta;
  return d;
}

type RotatedSurvivorCheck = (servedHash: string, servedPos: number) => boolean;

function currentEditedSpans(
  intervals: Array<{ from: number; to: number; delta: number }>,
): Array<{ from: number; to: number }> {
  const sorted = [...intervals].sort((a, b) => a.from - b.from);
  let shift = 0;
  const spans: Array<{ from: number; to: number }> = [];
  for (const r of sorted) {
    const start = r.from + shift;
    const end = r.to + shift + r.delta;
    if (end >= start) spans.push({ from: start, to: end });
    shift += r.delta;
  }
  return spans;
}

function isInSpans(p: number, spans: Array<{ from: number; to: number }>): boolean {
  for (const s of spans) if (p >= s.from && p <= s.to) return true;
  return false;
}

function buildRotatedSurvivorCheck(
  input: ComputeDriftInput,
  intervals: Array<{ from: number; to: number; delta: number }>,
): RotatedSurvivorCheck {
  const digests = input.servedCanonDigests;
  if (!digests || !digests.some((c) => c !== null)) return () => false;
  const spans = currentEditedSpans(intervals);
  const canonSource = input.resultCanonHashes;
  const resultCanon = typeof canonSource === "function" ? canonSource() : canonSource;
  if (resultCanon !== undefined) {
    const remaining = new Map<number, number>();
    for (let i = 0; i < input.resultLines.length; i++) {
      if (isInSpans(i, spans)) continue;
      const c = resultCanon[i]!;
      remaining.set(c, (remaining.get(c) ?? 0) + 1);
    }
    return (_servedHash, servedPos) => {
      const c = digests[servedPos] ?? null;
      if (c === null) return false;
      const key = Number(c);
      const left = remaining.get(key) ?? 0;
      if (left <= 0) return false;
      remaining.set(key, left - 1);
      return true;
    };
  }
  const remaining = new Map<string, number>();
  for (let i = 0; i < input.resultLines.length; i++) {
    if (isInSpans(i, spans)) continue;
    const c = canonDigest(input.resultLines[i] ?? "");
    remaining.set(c, (remaining.get(c) ?? 0) + 1);
  }
  return (_servedHash, servedPos) => {
    const c = digests[servedPos] ?? null;
    if (c === null) return false;
    const left = remaining.get(c) ?? 0;
    if (left <= 0) return false;
    remaining.set(c, left - 1);
    return true;
  };
}

type CurrentPositionResolver = (servedIndex: number, delta: number) => number;

/**
 * Builds the surviving-served-position list only when a row actually drifts: clean edits and
 * mirrors whose anchors all survive never allocate it or scan the served array for survivors.
 */
function createCurrentPositionResolver(
  input: ComputeDriftInput,
  lookup: ResultLookup,
): CurrentPositionResolver {
  let survivingPositions: number[] | undefined;
  return (servedIndex, delta) => {
    if (survivingPositions === undefined) {
      const positions: number[] = [];
      for (let p = 0; p < input.served.length; p++) {
        const hash = input.served[p];
        if (hash === null) continue;
        if (lookup.lastIndex(hash) >= 0) positions.push(p);
      }
      survivingPositions = positions;
    }
    return currentPositionOfDriftedFromPositions(
      input.served,
      survivingPositions,
      (hash) => lookup.lastIndex(hash),
      servedIndex,
      delta,
    );
  };
}

function collectDrifted(
  input: ComputeDriftInput,
  lookup: ResultLookup,
  currentPosition: CurrentPositionResolver,
  rangeFrom: number,
  rangeTo: number,
  isRotatedSurvivor: RotatedSurvivorCheck,
): {
  total: number;
  unshown: number;
  anyNotReported: boolean;
  driftedPositions: number[];
} {
  let total = 0;
  let unshown = 0;
  let anyNotReported = false;
  const driftedPositions: number[] = [];
  for (let p = 0; p < input.served.length; p++) {
    const servedHash = input.served[p];
    if (servedHash === null) continue;
    if (p >= rangeFrom && p <= rangeTo) continue;
    if (lookup.lastIndex(servedHash) >= 0) continue;
    if (isRotatedSurvivor(servedHash, p)) continue;
    total++;
    const delta = input.range?.delta ?? 0;
    const currentPos = currentPosition(p, delta);
    if (!input.reported.has(driftEpisodeKey(currentPos))) anyNotReported = true;
    if (
      currentPos >= 0 &&
      currentPos < input.resultHashes.length &&
      currentPos < input.resultLines.length
    )
      driftedPositions.push(currentPos);
    else unshown++;
  }
  return { total, unshown, anyNotReported, driftedPositions };
}

function collectDriftedIntervals(
  input: ComputeDriftInput,
  lookup: ResultLookup,
  currentPosition: CurrentPositionResolver,
  intervals: Array<{ from: number; to: number; delta: number }>,
  isRotatedSurvivor: RotatedSurvivorCheck,
): {
  total: number;
  unshown: number;
  anyNotReported: boolean;
  driftedPositions: number[];
} {
  let total = 0;
  let unshown = 0;
  let anyNotReported = false;
  const driftedPositions: number[] = [];
  for (let p = 0; p < input.served.length; p++) {
    const servedHash = input.served[p];
    if (servedHash === null) continue;
    if (isInIntervals(p, intervals)) continue;
    if (lookup.lastIndex(servedHash) >= 0) continue;
    if (isRotatedSurvivor(servedHash, p)) continue;
    total++;
    const delta = deltaBefore(p, intervals);
    const currentPos = currentPosition(p, delta);
    if (!input.reported.has(driftEpisodeKey(currentPos))) anyNotReported = true;
    if (
      currentPos >= 0 &&
      currentPos < input.resultHashes.length &&
      currentPos < input.resultLines.length
    )
      driftedPositions.push(currentPos);
    else unshown++;
  }
  return { total, unshown, anyNotReported, driftedPositions };
}
export function computeDrift(input: ComputeDriftInput): DriftNoticeResult | undefined {
  const cap = input.cap ?? SERVED_ROWS_CAP;
  const intervals = resolveIntervals(input);
  const useIntervals = Boolean(input.intervals && input.intervals.length > 0);
  const servedRange = useIntervals ? undefined : resolveServedRange(input);
  // Ref: https://github.com/Rianico/pi-better-edit/issues/422 — start from non-null served positions outside the edited range/intervals; when none exist (clean edit whose served rows are all edited), no result structure or canon pass runs.
  let hasCandidate = false;
  for (let p = 0; p < input.served.length; p++) {
    const servedHash = input.served[p];
    if (servedHash === null) continue;
    if (
      useIntervals
        ? isInIntervals(p, intervals)
        : p >= servedRange!.rangeFrom && p <= servedRange!.rangeTo
    )
      continue;
    hasCandidate = true;
    break;
  }
  if (!hasCandidate) return undefined;
  const lookup = createResultLookup(input);
  let rotatedCheck: RotatedSurvivorCheck | undefined;
  const isRotatedSurvivor: RotatedSurvivorCheck = (servedHash, servedPos) => {
    rotatedCheck ??= buildRotatedSurvivorCheck(input, intervals);
    return rotatedCheck(servedHash, servedPos);
  };
  const currentPosition = createCurrentPositionResolver(input, lookup);
  let total: number;
  let initialUnshown: number;
  let anyNotReported: boolean;
  let driftedPositions: number[];
  if (useIntervals) {
    ({
      total,
      unshown: initialUnshown,
      anyNotReported,
      driftedPositions,
    } = collectDriftedIntervals(input, lookup, currentPosition, intervals, isRotatedSurvivor));
  } else {
    ({
      total,
      unshown: initialUnshown,
      anyNotReported,
      driftedPositions,
    } = collectDrifted(
      input,
      lookup,
      currentPosition,
      servedRange!.rangeFrom,
      servedRange!.rangeTo,
      isRotatedSurvivor,
    ));
  }
  if (total === 0) return undefined;
  const countLabel = `${total} line(s)`;
  if (!anyNotReported) {
    return {
      text: `${DRIFT_NOTICE_HEADING} ${countLabel} changed outside the range (already reported) — re-read to refresh.`,
      rows: [],
      total,
      allAlreadyReported: true,
    };
  }
  let unshown = initialUnshown;
  const driftedSet = new Set(driftedPositions);
  const windowSet = new Set<number>();
  for (const pos of driftedPositions)
    for (const w of [pos - 1, pos, pos + 1])
      if (w >= 0 && w < input.resultLines.length) windowSet.add(w);
  const windowPositions = [...windowSet].sort((a, b) => a - b);
  const shownPositions = windowPositions.slice(0, cap);
  unshown += windowPositions.length - shownPositions.length;
  const rows: DriftRow[] = shownPositions.map((position) => ({
    position,
    hash: input.resultHashes[position]!,
    content: input.resultLines[position]!,
    drifted: driftedSet.has(position),
  }));
  const rowsText = fmtServedRows(rows, input.resultLines);
  const moreText = unshown > 0 ? `\n[... ${unshown} more — re-read to see]` : "";
  return {
    text: `${DRIFT_NOTICE_HEADING} ${countLabel} changed outside the range:\n${rowsText}${moreText}`,
    rows,
    total,
    allAlreadyReported: false,
  };
}

export interface DriftScan {
  text: string;
  /** The rows this notice showed, in file order; the commit leases them so they stay editable. */
  rows: ServedRow[];
}

export async function scanDrift(input: {
  sessionKey: string;
  served: (string | null)[];
  resultHashes: string[];
  resultLines: string[];
  /** Committed `file_snapshots.snapshot_hash` of the served result; binds the re-served leases. */
  contentHash: string;
  range?: ResolvedRange;
  intervals?: ResolvedRange[];
  path: string;
  servedCanonDigests?: (string | null)[];
  servedEvidence?: ServedAnchorEvidence;
  resultCanonHashes?: Uint32Array | (() => Uint32Array);
  /** The store the drift-reported set and episode records belong to; omitted, the process-wide store serves. */
  store?: HashStore;
}): Promise<DriftScan | undefined> {
  const handle = createSessionHandle(input.sessionKey, input.path, input.store);
  const reported = await handle.driftReported();
  const servedCanonDigests =
    input.servedCanonDigests ??
    (await handle.loadCanonDigests().catch(() => [] as (string | null)[]));
  const driftInput: ComputeDriftInput = {
    served: input.served,
    resultHashes: input.resultHashes,
    resultLines: input.resultLines,
    reported,
    ...(servedCanonDigests.length > 0 ? { servedCanonDigests } : {}),
    ...(input.servedEvidence !== undefined ? { servedEvidence: input.servedEvidence } : {}),
    ...(input.resultCanonHashes !== undefined
      ? { resultCanonHashes: input.resultCanonHashes }
      : {}),
    ...(input.intervals ? { intervals: input.intervals } : {}),
    ...(input.range ? { range: input.range } : {}),
  };
  const result = computeDrift(driftInput);
  if (!result || result.allAlreadyReported)
    return result ? { text: result.text, rows: [] } : undefined;
  const rows = result.rows.map((row) => ({ position: row.position, hash: row.hash }));
  await handle.recordTruncated(rows, input.resultLines.length, undefined, input.contentHash);
  await handle.markDriftReported(
    result.rows.filter((row) => row.drifted).map((row) => driftEpisodeKey(row.position)),
  );
  return { text: result.text, rows };
}
