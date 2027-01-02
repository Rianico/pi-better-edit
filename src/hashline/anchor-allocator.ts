/**
 * Raw-byte anchor allocation (ADR-0013): anchors derive from each line's raw bytes (file-scoped
 * via `fileBaseIndex`, or content-only via `contentBaseIndex`); the canon in `canon-epoch.ts` is
 * only the alignment digest the checksum-miss path pairs on. Plain functions only — there is no
 * allocator object, because allocation state is one `AnchorUsedBits` per call, passed explicitly.
 */
import { isAbsolute, resolve } from "node:path";
import { splitLines } from "../utils.js";
import { DomainError } from "../domain-errors.js";
import { reportDiagnostic } from "../diagnostics.js";
import type {
  HashSnapshotIO,
  HashSnapshotUpsertOptions,
  SnapshotLineageLine,
} from "../snapshot-store";
import type { LoadedSnapshotView } from "../snapshot-lineage.js";
import { pairLineageCurrDigests } from "./patience-pairing.js";
import { ALPHA, HASH_LEN } from "./alphabet.js";
import { contentChecksum, initHasher, xxh32 } from "./hasher.js";
import {
  fillLineDigests,
  mintBrandedLineDigests,
  parseSnapshotEpochShape,
  currentEpochSnapshotHash,
  registerSnapshotChecksum,
  verifiedSnapshotChecksum,
  type SnapshotChecksumHolder,
} from "./canon-epoch.js";

type HashPrior = {
  content: string;
  hashes: string[];
  removedHashes?: Set<string>;
};

export interface HashOptions {
  path: string;
  prior?: HashPrior;
  persist?: boolean;
  /**
   * The store-backed IO this call reads its cache from and persists through — the ONLY persistence
   * path (arch-03 rework). Absent means derive and return with no cache read and no write; there is
   * no ambient fallback, so a call that omits it cannot touch a store.
   */
  snapshotIO?: HashSnapshotIO;
  blockedHashes?: ReadonlySet<string>;
  /** Lines already split by a decode pass; when absent the implementation splits `content`. */
  lines?: readonly string[];
  /** Passed to `HashSnapshotIO.upsert`; see `HashSnapshotUpsertOptions`. Defaults to `false`. */
  retireLeases?: boolean;
  /**
   * Precomputed `file_snapshots.snapshot_hash` for `content` (#453): a lookup hint only. The
   * store lookup verifies it against `content` (one checksum) before honoring it, and upserts
   * never reuse its checksum — a stale key with no matching row is recomputed, never trusted.
   */
  snapshotHash?: string;
  /**
   * Decoded-content holder the snapshot hash was minted from (#453 round-3 follow-up):
   * when the store lookup's token registry binds this holder to this `content` string and
   * the supplied hash, verification is a lookup instead of a recompute. Absent on
   * external/legacy paths, which recompute once at the boundary as before.
   */
  snapshotHashHolder?: SnapshotChecksumHolder;
}

/**
 * The anchor assignment a walk can carry, for a caller that visits every line anyway.
 *
 *
 * A plan is single-use: `assign` carries the bit set of every anchor it has handed out, so replaying one
 * over a second walk keeps assigning from a space the first walk already spent. Ask for a fresh plan
 * instead. Nothing persists through it — the read path passes `noPersist`, and the authoritative
 * snapshot and lease write is `upsertSnapshotFor`, after the page is rendered.
 */
export interface AnchorWalk {
  /**
   * Assigns the next line's anchor, in walk order. Absent when `cached` carries the anchors already:
   * the store holds this content, so the caller still walks, it just skips the assignment.
   */
  assign?: (line: string) => string;
  /**
   * The anchors this content is served with, in line order — either the store's snapshot or the
   * checksum-miss alignment. Never persisted through this call.
   */
  cached?: string[];
  /**
   * The anchors the checksum-miss alignment retired — lines the latest lineage held and this content does
   * not. Present only when the alignment ran and retired something; the caller persists them as session
   * tombstones so a later fresh allocation cannot resurrect one.
   */
  retired?: string[];
  /**
   * The inherited line identities the alignment paired for THIS content, in line order — entry `i` is
   * line `i + 1`'s `line_id`, `null` for an unpaired line that materialization allocates fresh. Present
   * only when the checksum-miss alignment ran; a store cache hit already holds committed identities and
   * a fresh assignment has no prior to pair. Carries the same pairs `pairLineage` derived, so snapshot
   * materialization persists them instead of pairing the same content a second time.
   */
  lineIds?: (number | null)[];
  /** The byte-backed cache-hit view, when the snapshot hit was read through `getView`. */
  view?: LoadedSnapshotView;
  /** Alignment digests for this content, when the checksum-miss alignment ran. */
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
}

/**
 * The explicit return of `hashesForDetailed`: everything the former out-parameters mutated into
 * caller-owned holders, returned instead. `hashesFor` is the same computation projected to the
 * anchor list alone.
 */
export interface HashesForResult {
  hashes: string[];
  /** Anchors the latest lineage held and this content does not (deleted lines), for tombstoning. */
  retiredHashes: string[];
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
  lineIds?: (number | null)[];
  /** The cache-hit view, when the hit was read through `getView`. */
  view?: LoadedSnapshotView;
}

export const HASH_SPACE = ALPHA.length ** HASH_LEN;
const BITSET_WORDS = Math.ceil(HASH_SPACE / 32);
// Ref: docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md
const DIGIT_CHARS = ALPHA.split("").filter((c) => c >= "0" && c <= "9");
const RESERVED_HASH_SPELLINGS = DIGIT_CHARS.length ** HASH_LEN;
export const USABLE_HASH_SPACE = HASH_SPACE - RESERVED_HASH_SPELLINGS;
export const DIGIT_ANCHOR_RE = new RegExp(`^[${DIGIT_CHARS.join("")}]{${HASH_LEN}}$`);
/** The single dense-bit writer (#453 round-2 P3): every bitset mutation — reserved band, sparse promotion, allocation — funnels here so occupancy can never be written in two shapes. */
function writeUsedBit(words: Uint32Array, idx: number): void {
  words[idx >>> 5] |= 1 << (idx & 31);
}

const RESERVED_BITS: Uint32Array = (() => {
  const digitIdx = DIGIT_CHARS.map((c) => ALPHA.indexOf(c));
  const radix = digitIdx.length;
  const base = ALPHA.length;
  const bits = new Uint32Array(BITSET_WORDS);
  for (let n = 0; n < RESERVED_HASH_SPELLINGS; n++) {
    let idx = 0;
    let mult = 1;
    let m = n;
    for (let j = 0; j < HASH_LEN; j++) {
      idx += digitIdx[m % radix]! * mult;
      m = Math.floor(m / radix);
      mult *= base;
    }
    writeUsedBit(bits, idx);
  }
  return bits;
})();
export const MAX_HASH_LINES = USABLE_HASH_SPACE;
export const HASH_SPACE_EXHAUSTED_PAYLOAD = {
  limitKind: "hash-space",
  limit: USABLE_HASH_SPACE,
} as const;

/**
 * The allocation bitset and its set-bit count travel together (issue #389): `setUsedBit`
 * is the only writer, so the count cannot drift from the bits it counts. A full space then
 * answers `E_LARGE_FILE` in constant time instead of sweeping all 14,776,336 bits. Both are
 * per call, matching the bitset lifetime, and both start with the reserved all-digit band.
 */
interface UsedBits {
  bits: Uint32Array;
  count: number;
  /** Sparse mode (#453): the open-addressed index set below; `undefined` once promoted to the full bitset. */
  sparse?: SparseUsedIndexSet | undefined;
}

/** Empty-slot sentinel for the sparse index table. Every valid anchor index is `< HASH_SPACE` (14,776,336), so `UINT32_MAX` can never collide with a real entry. */
export const SPARSE_INDEX_EMPTY = 0xffff_ffff;

/**
 * Open-addressed used-anchor index set (#453 round-2): a power-of-two `Uint32Array` table keyed by
 * anchor index, linear probing, doubling growth at 50% load. Capacity stays sub-linear in the file
 * size (a 100k-line file needs a 262,144-slot / 1MiB table vs the 1.85MiB / 461,761-word bitset a
 * clone would otherwise slice per span) and promotion to the dense bitset happens only near
 * saturation of the usable hash space — practically unreachable for any real file.
 */
export interface SparseUsedIndexSet {
  table: Uint32Array;
  /** Non-reserved entries held (excludes the all-digit reservation, which sparse mode checks by predicate). */
  size: number;
  /** Promotion threshold: past this many entries the set promotes to the full bitset. */
  promoteAt: number;
}

/** Non-reserved entries a sparse used-anchor set holds before promotion to the full bitset (#453 round-3): the size crossover where sparse-table bytes meet bitset bytes. The bitset is `BITSET_WORDS` words (461,761 words ≈ 1.85MiB); the sparse table is a power-of-two `Uint32Array` grown at >50% load, so at the 131,072-entry threshold its length is 262,144 slots × 4B = 1MiB — past that the dense bitset is no larger, so promote there. A 100k-line file (262,144 sparse slots) stays sparse. */
export const SPARSE_USED_THRESHOLD = 2 ** Math.floor(Math.log2(BITSET_WORDS)) / 2;

/** Cap on a pre-sized sparse table (#481): 262,144 slots = 1 MiB, the table size at the crossover threshold above. An expected count past the cap pre-sizes at the cap and promotes at `promoteAt` during marking exactly as a default-grown set does — never a larger sparse table, never an eager dense bitset. */
export const SPARSE_TABLE_MAX_SLOTS = 262_144;

/** Expected used entries above which a *cold-start* used-set (`newDenseUsedBits`) starts as the full bitset instead of sparse (#453 follow-up: sparse only wins below ~1k entries on a cold walk; measured cold-read-30k +101M instructions with `Set`-based sparse at 30k). Whole-file cold walks (content-only, file-scoped, alignment) take this branch once expected >1024 — cache-miss/drift loads included; the edit/splice paths (stable remap, `LineTable` splice) start sparse via `newSparseUsedBits` instead. */
export const BITSET_MIN_EXPECTED_USED = 1024;
const DIGIT_INDEX: readonly boolean[] = (() => {
  const flags = Array.from<boolean>({ length: ALPHA.length }).fill(false);
  for (const ch of DIGIT_CHARS) flags[ALPHA.indexOf(ch)] = true;
  return flags;
})();

/** The all-digit reservation as a predicate on an anchor index (#453 sparse mode): every base-`ALPHA` digit is a digit char. */
function isReservedIndex(idx: number): boolean {
  let rest = idx;
  for (let j = 0; j < HASH_LEN; j++) {
    if (!DIGIT_INDEX[rest % ALPHA.length]) return false;
    rest = (rest / ALPHA.length) | 0;
  }
  return true;
}

function sparseSlot(table: Uint32Array, idx: number): number {
  return (Math.imul(idx, 2654435761) >>> 0) & (table.length - 1);
}

function sparseHas(set: SparseUsedIndexSet, idx: number): boolean {
  const { table } = set;
  const mask = table.length - 1;
  let slot = sparseSlot(table, idx);
  for (;;) {
    const value = table[slot]!;
    if (value === SPARSE_INDEX_EMPTY) return false;
    if (value === idx) return true;
    slot = (slot + 1) & mask;
  }
}

function sparseInsertRaw(table: Uint32Array, idx: number): void {
  const mask = table.length - 1;
  let slot = sparseSlot(table, idx);
  while (table[slot] !== SPARSE_INDEX_EMPTY) slot = (slot + 1) & mask;
  table[slot] = idx;
}

function sparseGrow(set: SparseUsedIndexSet): void {
  const grown = new Uint32Array(set.table.length * 2).fill(SPARSE_INDEX_EMPTY);
  for (const idx of set.table) {
    if (idx !== SPARSE_INDEX_EMPTY) sparseInsertRaw(grown, idx);
  }
  set.table = grown;
}

function sparseSlotsForExpected(expectedCount: number): number {
  let slots = 16;
  const target = Math.min(2 * expectedCount, SPARSE_TABLE_MAX_SLOTS);
  while (slots < target) slots *= 2;
  return slots;
}

function newSparseIndexSet(promoteAt: number, expectedCount = 0): SparseUsedIndexSet {
  return {
    table: new Uint32Array(sparseSlotsForExpected(expectedCount)).fill(SPARSE_INDEX_EMPTY),
    size: 0,
    promoteAt,
  };
}

function fullUsedBits(): UsedBits {
  const bits = new Uint32Array(BITSET_WORDS);
  bits.set(RESERVED_BITS);
  return { bits, count: RESERVED_HASH_SPELLINGS };
}

/** Cold-start used-set (#453 round-2): dense when the expected size dwarfs the sparse crossover, sparse otherwise. Only whole-file walks that allocate every anchor up front may use this. */
function newDenseUsedBits(expectedUsed = 0): UsedBits {
  if (expectedUsed > BITSET_MIN_EXPECTED_USED) return fullUsedBits();
  return newSparseUsedBits();
}

/** Sparse used-set regardless of expected size (#453 round-2): the splice/edit path clones this per span, so it must never allocate the 1.85MB bitset for a large file; promotion past `SPARSE_USED_THRESHOLD` (the sparse/bitset byte crossover, ~131k entries) falls back to the full bitset. `promoteAt` exists so tests can pin promotion at a small threshold without filling the hash space. */
function newSparseUsedBits(promoteAt: number = SPARSE_USED_THRESHOLD, expectedCount = 0): UsedBits {
  return {
    bits: new Uint32Array(0),
    count: RESERVED_HASH_SPELLINGS,
    sparse: newSparseIndexSet(promoteAt, expectedCount),
  };
}

function promoteUsedBits(used: UsedBits): void {
  const promoted = fullUsedBits();
  for (const idx of used.sparse!.table) {
    if (idx !== SPARSE_INDEX_EMPTY) writeUsedBit(promoted.bits, idx);
  }
  used.bits = promoted.bits;
  used.count = promoted.count + used.sparse!.size;
  used.sparse = undefined;
}

export const HASH_PROBE_STRIDE = ALPHA.length ** 2 + ALPHA.length + 1;

const ALPHA_INDEX = new Int16Array(256).fill(-1);
for (let i = 0; i < ALPHA.length; i++) ALPHA_INDEX[ALPHA.charCodeAt(i)] = i;

function hashToIndex(hash: string): number {
  let idx = 0;
  for (let j = 0; j < HASH_LEN; j++) {
    const code = hash.charCodeAt(j);
    const charIdx = code < 256 ? ALPHA_INDEX[code]! : -1;
    if (charIdx < 0) return -1;
    idx = idx * ALPHA.length + charIdx;
  }
  return idx;
}

function nearestNew(candidates: number[], target: number): number {
  let lo = 0;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candidates[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  const left = lo - 1;
  const right = lo;
  if (
    left >= 0 &&
    (right >= candidates.length || target - candidates[left]! <= candidates[right]! - target)
  ) {
    return left;
  }
  return right < candidates.length ? right : -1;
}

export function canonicalAnchorPath(path: string): string {
  if (!isAbsolute(path)) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: `Anchor derivation requires an absolute file path, got ${JSON.stringify(path)}.`,
    });
  }
  return resolve(path);
}
// Ref: docs/adr/0013-anchor-identity-derives-from-raw-bytes.md
function contentBaseIndex(line: string): number {
  return (xxh32(line) >>> 14) % HASH_SPACE;
}
export function fileBaseIndex(line: string, pathSeed: number): number {
  return (xxh32(line, pathSeed) >>> 0) % HASH_SPACE;
}
/**
 * Char-code table for `idxToHash` (#384): one anchor is four lookups plus a single
 * `String.fromCharCode` call, measured 7x faster than prepend string building over 50k anchors.
 * `idxToHash` stays pure, so this changes cost only, never the derived spelling. The two module-load
 * guards keep a width or alphabet bump from silently deriving wrong anchors.
 */
if (HASH_LEN !== 4) {
  throw new DomainError("E_INTERNAL_INVARIANT", {
    message: `Anchor materialization hardcodes four digits; HASH_LEN is ${HASH_LEN}.`,
  });
}
const ALPHA_CODES = new Uint8Array(ALPHA.length);
for (let i = 0; i < ALPHA.length; i++) {
  const code = ALPHA.charCodeAt(i);
  if (code > 0xff) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: `Anchor materialization packs char codes into a Uint8Array; ALPHA[${i}] is above U+00FF.`,
    });
  }
  ALPHA_CODES[i] = code;
}
function anchorSpelling(idx: number): string {
  const base = ALPHA.length;
  const d0 = ALPHA_CODES[idx % base];
  idx = (idx / base) | 0;
  const d1 = ALPHA_CODES[idx % base];
  idx = (idx / base) | 0;
  const d2 = ALPHA_CODES[idx % base];
  idx = (idx / base) | 0;
  const d3 = ALPHA_CODES[idx % base];
  return String.fromCharCode(d3, d2, d1, d0);
}

function getUsedBit(used: UsedBits, idx: number): boolean {
  if (used.sparse !== undefined) return isReservedIndex(idx) || sparseHas(used.sparse, idx);
  return ((used.bits[idx >>> 5] >>> (idx & 31)) & 1) !== 0;
}

function setUsedBit(used: UsedBits, idx: number): void {
  if (used.sparse !== undefined) {
    const sparse = used.sparse;
    if (isReservedIndex(idx) || sparseHas(sparse, idx)) return;
    if (sparse.size + 1 > sparse.promoteAt) {
      promoteUsedBits(used);
      writeUsedBit(used.bits, idx);
      used.count++;
      return;
    }
    if ((sparse.size + 1) * 2 > sparse.table.length) sparseGrow(sparse);
    sparseInsertRaw(sparse.table, idx);
    sparse.size++;
    used.count++;
    return;
  }
  const word = idx >>> 5;
  const mask = 1 << (idx & 31);
  if ((used.bits[word] & mask) !== 0) return;
  writeUsedBit(used.bits, idx);
  used.count++;
}

export function nextFreeBit(used: UsedBits, start: number): number {
  const totalBits = HASH_SPACE;
  if (used.count === totalBits) {
    throw new DomainError("E_LARGE_FILE", HASH_SPACE_EXHAUSTED_PAYLOAD);
  }
  let idx = start % totalBits;
  for (let i = 0; i < totalBits; i++) {
    if (!getUsedBit(used, idx)) return idx;
    idx += HASH_PROBE_STRIDE;
    if (idx >= totalBits) idx -= totalBits;
  }
  throw new DomainError("E_LARGE_FILE", HASH_SPACE_EXHAUSTED_PAYLOAD);
}

function allocateUsedIndex(used: UsedBits, baseIdx: number, hint: { value: number }): number {
  if (!getUsedBit(used, baseIdx)) {
    setUsedBit(used, baseIdx);
    hint.value = baseIdx + HASH_PROBE_STRIDE;
    return baseIdx;
  }
  const nextIdx = nextFreeBit(used, hint.value);
  setUsedBit(used, nextIdx);
  hint.value = nextIdx + HASH_PROBE_STRIDE;
  return nextIdx;
}

export type AnchorUsedBits = UsedBits;

/** Default used-set (#453 round-3): the one sparse constructor path. Dense cold walks ask `newDenseAnchorUsedBits` explicitly. */
export function newAnchorUsedBits(): AnchorUsedBits {
  return newSparseUsedBits();
}

/** Cold-start used-set (#453 round-2): dense above `BITSET_MIN_EXPECTED_USED`, sparse below. Whole-file walks only — never the splice/edit path. */
export function newDenseAnchorUsedBits(expectedUsed = 0): AnchorUsedBits {
  return newDenseUsedBits(expectedUsed);
}

/** Sparse-first used-set for the LineTable splice path (#453 round-2): never eager-dense for a large expected count. `promoteAt` is a test seam for pinning promotion at a small threshold. `expectedCount` (#481) pre-sizes the sparse table once at the final power-of-two size (≥2× expected, capped at `SPARSE_TABLE_MAX_SLOTS`) instead of rehash-growing from 16 slots; no-arg construction keeps the 16-slot default. */
export function newSparseAnchorUsedBits(
  promoteAt: number = SPARSE_USED_THRESHOLD,
  expectedCount = 0,
): AnchorUsedBits {
  return newSparseUsedBits(promoteAt, expectedCount);
}

export function cloneAnchorUsedBits(used: AnchorUsedBits): AnchorUsedBits {
  if (used.sparse !== undefined) {
    return {
      bits: new Uint32Array(0),
      count: used.count,
      sparse: {
        table: used.sparse.table.slice(),
        size: used.sparse.size,
        promoteAt: used.sparse.promoteAt,
      },
    };
  }
  return { bits: used.bits.slice(), count: used.count };
}

export function markAnchorUsedBit(used: AnchorUsedBits, anchor: string): number {
  const idx = hashToIndex(anchor);
  if (idx >= 0) setUsedBit(used, idx);
  return idx;
}

export function allocateAnchorBit(
  used: AnchorUsedBits,
  baseIdx: number,
  hint: { value: number },
): { anchor: string; index: number } {
  const index = allocateUsedIndex(used, baseIdx, hint);
  return { anchor: anchorSpelling(index), index };
}

function assignHash(used: UsedBits, baseIdx: number, hint: { value: number }): string {
  return anchorSpelling(allocateUsedIndex(used, baseIdx, hint));
}

/**
 * The per-line step of `lineHashesPure`, split out so the served read can run it inside its
 * own walk over the text instead of calling back for a whole-content array. The walk carries
 * the file's path seed when the caller knows the file, so the served read's anchors agree with
 * `hashesFor`'s file-scoped ones; pathless callers stay content-only (`contentBaseIndex`, the
 * single owner beside `fileBaseIndex`).
 */
export function newLineAssigner(
  blockedHashes?: ReadonlySet<string>,
  pathSeed?: number,
  expectedUsed = 0,
): (line: string) => string {
  const used = newDenseUsedBits(expectedUsed + (blockedHashes?.size ?? 0));
  const hint = { value: 0 };
  if (blockedHashes) {
    for (const h of blockedHashes) markHashUsed(h, used, hint);
  }
  return (line: string): string => {
    const baseIdx = pathSeed === undefined ? contentBaseIndex(line) : fileBaseIndex(line, pathSeed);
    return assignHash(used, baseIdx, hint);
  };
}

function lineHashesPure(content: string, blockedHashes?: ReadonlySet<string>): string[] {
  const lines = splitLines(content);
  const assign = newLineAssigner(blockedHashes, undefined, lines.length);
  const hashes: string[] = [];
  for (const line of lines) hashes.push(assign(line));
  return hashes;
}

function fileScopedHashes(
  content: string,
  pathSeed: number,
  blockedHashes?: ReadonlySet<string>,
  precomputedLines?: readonly string[],
): string[] {
  const lines = precomputedLines ?? splitLines(content);
  const hashes = Array.from<string>({ length: lines.length });
  const used = newDenseUsedBits(lines.length + (blockedHashes?.size ?? 0));
  const hint = { value: 0 };
  if (blockedHashes) {
    for (const h of blockedHashes) markHashUsed(h, used, hint);
  }
  for (let i = 0; i < lines.length; i++) {
    const h = assignHash(used, fileBaseIndex(lines[i]!, pathSeed), hint);
    hashes[i] = h;
  }
  return hashes;
}

/**
 * The checksum-miss path: align `content` against the latest committed lineage with the same pairing
 * the edit path uses, so a duplicate keeps its anchor. `pairLineage` owns the whole rule — the pin-bounded
 * engine plus its homogeneous-run ordinal carry — so anchors and `line_id`s resolve alike.
 *
 * Blocking rule: a carried anchor is always marked used; a retired anchor only when its canon occurred more than
 * once in the lineage. That key is canon multiplicity, not the raw digest, because pairing and lease identity are
 * canon-scoped (docs/adr/0013-anchor-identity-derives-from-raw-bytes.md), so a canon-colliding survivor takes a
 * probe spelling after the miss — the accepted over-block cost. A canon seen once stays free, so a pure reorder
 * never rotates unchanged bytes; unpaired lines allocate fresh and carried reclaims keep `retiredHashes` disjoint.
 * Returns the anchors and inherited line identities the same pairing yielded for materialization.
 */
function alignToLatestLineage(
  content: string,
  latest: readonly SnapshotLineageLine[],
  pathSeed: number,
  blockedHashes?: ReadonlySet<string>,
  precomputedLines?: readonly string[],
): {
  hashes: string[];
  retiredHashes: string[];
  lineIds: (number | null)[];
  canonHashes: Uint32Array;
  rawHashes: Uint32Array;
} {
  const lines = precomputedLines ?? splitLines(content);
  const contiguous = latest.every((row, index) => row.lineNumber === index + 1);
  const currCanon = new Uint32Array(lines.length);
  const currRaw = new Uint32Array(lines.length);
  fillLineDigests(lines, currCanon, currRaw);
  // Ref: docs/adr/0013-anchor-identity-derives-from-raw-bytes.md — curr pairs straight off the parallel digest arrays; no per-line descriptor objects are allocated (#454).
  const pairing = pairLineageCurrDigests(latest, currCanon, currRaw);

  const newHashes = Array.from<string>({ length: lines.length });
  const lineIds: (number | null)[] = Array.from({ length: lines.length }, () => null);
  const byLineNumber = contiguous ? undefined : new Map(latest.map((row) => [row.lineNumber, row]));
  const pairedFlags = contiguous ? new Uint8Array(latest.length + 1) : undefined;
  const pairedSet = contiguous ? undefined : new Set<number>();
  const markPaired = (lineNumber: number): void => {
    if (pairedFlags !== undefined) pairedFlags[lineNumber] = 1;
    else pairedSet!.add(lineNumber);
  };
  const isPaired = (lineNumber: number): boolean =>
    pairedFlags !== undefined ? pairedFlags[lineNumber] === 1 : pairedSet!.has(lineNumber);
  // Ref: docs/adr/0013-anchor-identity-derives-from-raw-bytes.md — markHashUsed only raises the hint to max(marked)+stride, so marking during the pair loop yields the identical used set and hint as latest-order marking.
  const allPairedContiguous = contiguous && pairing.size === latest.length;
  const used = newDenseUsedBits(lines.length + latest.length + (blockedHashes?.size ?? 0));
  const hint = { value: 0 };
  let pairedRows = 0;
  for (const [prevLine, currLine] of pairing) {
    const row = contiguous ? latest[prevLine - 1] : byLineNumber!.get(prevLine);
    if (row === undefined) continue;
    newHashes[currLine - 1] = row.anchor;
    lineIds[currLine - 1] = row.lineId;
    markPaired(prevLine);
    pairedRows++;
    if (allPairedContiguous) markHashUsed(row.anchor, used, hint);
  }

  const retiredCandidates: string[] = [];
  if (!(allPairedContiguous && pairedRows === latest.length)) {
    const seenCanons = new Set<number>();
    const twinCanons = new Set<number>();
    for (const row of latest) {
      if (seenCanons.has(row.canonHash)) twinCanons.add(row.canonHash);
      else seenCanons.add(row.canonHash);
      if (!isPaired(row.lineNumber)) retiredCandidates.push(row.anchor);
    }
    for (const row of latest) {
      if (isPaired(row.lineNumber) || twinCanons.has(row.canonHash)) {
        markHashUsed(row.anchor, used, hint);
      }
    }
  }
  if (blockedHashes) {
    for (const h of blockedHashes) markHashUsed(h, used, hint);
  }

  for (let i = 0; i < lines.length; i++) {
    if (newHashes[i]) continue;
    newHashes[i] = assignHash(used, fileBaseIndex(lines[i]!, pathSeed), hint);
  }
  const retiredHashes: string[] = [];
  if (retiredCandidates.length > 0) {
    const liveAnchors = new Set(newHashes);
    for (const anchor of retiredCandidates) {
      if (!liveAnchors.has(anchor)) retiredHashes.push(anchor);
    }
  }
  const branded = mintBrandedLineDigests(currCanon, currRaw);
  return {
    hashes: newHashes,
    retiredHashes,
    lineIds,
    canonHashes: branded.canonHashes,
    rawHashes: branded.rawHashes,
  };
}
/** Best-effort lineage read: a failed or absent store loses alignment, never correctness. */
async function readLatestLineage(
  snapshotIO: HashSnapshotIO | undefined,
  path: string,
): Promise<SnapshotLineageLine[] | undefined> {
  if (!snapshotIO) return undefined;
  try {
    return await snapshotIO.latestLineage(path);
  } catch (error) {
    reportDiagnostic("hashline", "Failed to read latest lineage for alignment:", error);
    return undefined;
  }
}

function buildOldHashIndex(oldHashes: string[], used: UsedBits): Map<string, number> {
  const oldHashIndex = new Map<string, number>();
  for (let i = 0; i < oldHashes.length; i++) {
    const hash = oldHashes[i]!;
    oldHashIndex.set(hash, i);
    const idx = hashToIndex(hash);
    if (idx >= 0) setUsedBit(used, idx);
  }
  return oldHashIndex;
}
function collectRemovedIndexes(
  removed: Set<string>,
  oldHashIndex: Map<string, number>,
): Set<number> {
  const removedIndexes = new Set<number>();
  for (const hash of removed) {
    const idx = oldHashIndex.get(hash);
    if (idx !== undefined) removedIndexes.add(idx);
  }
  return removedIndexes;
}
function computeSpan(
  removedIndexes: Set<number>,
  oldLen: number,
  newLen: number,
): { spanStart: number; spanEnd: number; shiftAfterSpan: number } {
  let spanStart = oldLen;
  let spanEnd = -1;
  for (const idx of removedIndexes) {
    if (idx < spanStart) spanStart = idx;
    if (idx > spanEnd) spanEnd = idx;
  }
  const spanLen = spanEnd >= spanStart ? spanEnd - spanStart + 1 : 0;
  const replacementLen = newLen - oldLen + spanLen;
  const shiftAfterSpan = spanEnd >= spanStart ? replacementLen - spanLen : 0;
  return { spanStart, spanEnd, shiftAfterSpan };
}
function partitionEntries(
  oldHashes: string[],
  removedIndexes: Set<number>,
): {
  survivors: { index: number; hash: string }[];
  removedEntries: { index: number; hash: string }[];
} {
  const survivors: { index: number; hash: string }[] = [];
  const removedEntries: { index: number; hash: string }[] = [];
  for (let i = 0; i < oldHashes.length; i++) {
    const entry = { index: i, hash: oldHashes[i]! };
    if (removedIndexes.has(i)) removedEntries.push(entry);
    else survivors.push(entry);
  }
  return { survivors, removedEntries };
}
function buildNewByContent(newLines: string[]): Map<string, number[]> {
  const newByContent = new Map<string, number[]>();
  for (let i = 0; i < newLines.length; i++) {
    const key = newLines[i]!;
    const list = newByContent.get(key);
    if (list) list.push(i);
    else newByContent.set(key, [i]);
  }
  return newByContent;
}
function markHashUsed(hash: string, used: UsedBits, hint: { value: number }): void {
  const idx = hashToIndex(hash);
  if (idx < 0) return;
  setUsedBit(used, idx);
  if (idx + HASH_PROBE_STRIDE > hint.value) hint.value = idx + HASH_PROBE_STRIDE;
}
function reuseSurvivorHashes(
  survivors: { index: number; hash: string }[],
  oldLines: string[],
  newByContent: Map<string, number[]>,
  newHashes: string[],
  used: UsedBits,
  hint: { value: number },
  spanEnd: number,
  shiftAfterSpan: number,
): void {
  for (const entry of survivors) {
    const candidates = newByContent.get(oldLines[entry.index]!);
    if (!candidates || candidates.length === 0) continue;
    const target = entry.index > spanEnd ? entry.index + shiftAfterSpan : entry.index;
    const pos = nearestNew(candidates, target);
    if (pos < 0) continue;
    const newIdx = candidates.splice(pos, 1)[0]!;
    newHashes[newIdx] = entry.hash;
    markHashUsed(entry.hash, used, hint);
  }
}

function allocateFreshHashes(
  newLines: string[],
  newHashes: string[],
  used: UsedBits,
  hint: { value: number },
  pathSeed: number,
): void {
  for (let i = 0; i < newLines.length; i++) {
    if (newHashes[i]) continue;
    const baseIdx = fileBaseIndex(newLines[i]!, pathSeed);
    const h = assignHash(used, baseIdx, hint);
    newHashes[i] = h;
  }
}
function mapStableHashes(
  oldContent: string,
  oldHashes: string[],
  newContent: string,
  pathSeed: number,
  removedHashes?: Set<string>,
  blockedHashes?: ReadonlySet<string>,
): string[] {
  const oldLines = splitLines(oldContent);
  const newLines = splitLines(newContent);
  const newHashes: string[] = [];
  newHashes.length = newLines.length;
  const used = newSparseUsedBits();
  const hint = { value: 0 };
  const removed = removedHashes ?? new Set<string>();
  const oldHashIndex = buildOldHashIndex(oldHashes, used);
  if (blockedHashes) {
    for (const h of blockedHashes) markHashUsed(h, used, hint);
  }
  const removedIndexes = collectRemovedIndexes(removed, oldHashIndex);
  const { spanEnd, shiftAfterSpan } = computeSpan(removedIndexes, oldLines.length, newLines.length);
  const { survivors } = partitionEntries(oldHashes, removedIndexes);
  const newByContent = buildNewByContent(newLines);
  reuseSurvivorHashes(
    survivors,
    oldLines,
    newByContent,
    newHashes,
    used,
    hint,
    spanEnd,
    shiftAfterSpan,
  );
  allocateFreshHashes(newLines, newHashes, used, hint, pathSeed);
  return newHashes;
}

/**
 * Whether adding an edit's own `removedHashes` to `blockedHashes` alongside `mapStableHashes` can
 * change the anchors `hashesFor` assigns for `newContent` from the same `prior`.
 *
 * `mapStableHashes` already marks every old anchor used, so a removed hash present in the prior
 * hash list only raises the probe hint; it can move a fresh anchor only when that hint outranks
 * every reused survivor and the first fresh anchor probes an already-used base index. Conservative:
 * `true` tells the caller to recompute with the authoritative blocked set; `false` guarantees the
 * single pass produced the same anchors.
 */
export function removedHashesMayShiftAllocation(
  oldContent: string,
  oldHashes: readonly string[],
  newContent: string,
  removedHashes: ReadonlySet<string>,
): boolean {
  if (removedHashes.size === 0) return false;
  const newLines = splitLines(newContent);
  if (newLines.length === 0) return false;
  const oldLines = splitLines(oldContent);
  if (oldLines.length !== oldHashes.length) return true;
  const oldHashIndex = new Map<string, number>();
  for (let i = 0; i < oldHashes.length; i++) oldHashIndex.set(oldHashes[i]!, i);
  const removedIndexes = new Set<number>();
  let removedMax = -1;
  for (const hash of removedHashes) {
    const idx = hashToIndex(hash);
    if (idx >= 0 && idx > removedMax) removedMax = idx;
    const oldIdx = oldHashIndex.get(hash);
    if (oldIdx === undefined) {
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the authoritative pass marks a hash the prior does not hold, changing the used bitset.
      if (idx >= 0) return true;
      continue;
    }
    removedIndexes.add(oldIdx);
  }
  if (removedMax < 0) return false;
  const survivorCounts = new Map<string, number>();
  for (let i = 0; i < oldHashes.length; i++) {
    if (removedIndexes.has(i)) continue;
    const line = oldLines[i]!;
    survivorCounts.set(line, (survivorCounts.get(line) ?? 0) + 1);
  }
  const newCounts = new Map<string, number>();
  for (const line of newLines) newCounts.set(line, (newCounts.get(line) ?? 0) + 1);
  let freshExists = false;
  for (const [line, count] of newCounts) {
    if (count > (survivorCounts.get(line) ?? 0)) {
      freshExists = true;
      break;
    }
  }
  if (!freshExists) return false;
  for (let i = 0; i < oldHashes.length; i++) {
    if (removedIndexes.has(i)) continue;
    const idx = hashToIndex(oldHashes[i]!);
    if (idx < removedMax) continue;
    const line = oldLines[i]!;
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — every survivor of a content whose new count covers its survivor count is reused, so its markHashUsed raises the single-pass hint at least to the blocked removed hash's hint.
    if ((survivorCounts.get(line) ?? 0) <= (newCounts.get(line) ?? 0)) return false;
  }
  return true;
}
interface SnapshotHit {
  anchors: string[];
  view?: LoadedSnapshotView;
  checksum?: string | undefined;
}

/**
 * The single snapshot-cache lookup shared by `anchorsForWalk` and `hashesForDetailed`: one
 * `getView`/`get` choice, one anchor-length check, one error log. A zero/short anchor list (e.g.
 * a legacy 0-line empty row) is a miss, never a hit. `wantView` picks `getView` when the store
 * offers it, so the caller can reuse the decoded view instead of re-deriving digests and line
 * identities; otherwise the plain `get` anchor list is enough.
 */
async function lookupSnapshotHit(
  snapshotIO: HashSnapshotIO,
  path: string,
  content: string,
  persist: boolean,
  precomputedHash: string | undefined,
  holder: SnapshotChecksumHolder | undefined,
  lineCount: number,
  wantView: boolean,
): Promise<SnapshotHit | undefined> {
  try {
    if (wantView && snapshotIO.getView !== undefined) {
      const view = await snapshotIO.getView(path, content, persist, precomputedHash, holder);
      if (view !== undefined && view.lineCount === lineCount) {
        return {
          anchors: view.anchors(),
          view,
          checksum: parseSnapshotEpochShape(view.snapshotHash)?.checksum,
        };
      }
      return undefined;
    }
    const anchors = await snapshotIO.get(path, content, persist, precomputedHash, holder);
    return anchors !== undefined && anchors.length === lineCount ? { anchors } : undefined;
  } catch (error) {
    reportDiagnostic("hashline", "Failed to read hash store snapshot:", error);
    return undefined;
  }
}

/**
 * The anchor assignment for a content whose lines the caller is about to walk themselves.
 *
 * The served read walks the text once — assigning an anchor AND keeping the page — which a
 * `hashesFor` call cannot drive because it must finish the whole array first. Everything else is
 * `hashesFor`'s behaviour: the same snapshot cache and the same `blockedHashes` handling.
 *
 * `prior` (the stable remap) needs the old AND new line arrays, and pathless hashing has no store
 * to hand a walk to, so both stay whole-content calls here.
 */
export async function anchorsForWalk(content: string, options?: HashOptions): Promise<AnchorWalk> {
  await initHasher();
  const path = options?.path;
  const persist = options?.persist ?? true;
  const snapshotIO = options?.snapshotIO;
  if (!path || options?.prior) {
    const result = await hashesForDetailed(content, {
      ...options,
      path: path ?? "",
    });
    return walkPlan(result);
  }

  const lineCount = options?.lines?.length ?? splitLines(content).length;
  if (snapshotIO) {
    const hit = await lookupSnapshotHit(
      snapshotIO,
      path,
      content,
      persist,
      currentEpochSnapshotHash(options?.snapshotHash),
      options?.snapshotHashHolder,
      lineCount,
      true,
    );
    if (hit)
      return walkPlan({
        hashes: hit.anchors,
        retiredHashes: [],
        ...(hit.view !== undefined ? { view: hit.view } : {}),
      });
  }
  const pathSeed = xxh32(canonicalAnchorPath(path));
  const latest = await readLatestLineage(snapshotIO, path);
  if (latest && latest.length > 0) {
    const aligned = alignToLatestLineage(
      content,
      latest,
      pathSeed,
      options?.blockedHashes,
      options?.lines,
    );
    return walkPlan({
      hashes: aligned.hashes,
      retiredHashes: aligned.retiredHashes,
      lineIds: aligned.lineIds,
      canonHashes: aligned.canonHashes,
      rawHashes: aligned.rawHashes,
    });
  }
  return {
    assign: newLineAssigner(options?.blockedHashes, pathSeed, options?.lines?.length ?? 0),
  };
}

/** Project a detailed result onto the walk plan a caller that visits every line consumes. */
function walkPlan(result: HashesForResult): AnchorWalk {
  return {
    cached: result.hashes,
    ...(result.lineIds !== undefined ? { lineIds: result.lineIds } : {}),
    ...(result.retiredHashes.length > 0 ? { retired: result.retiredHashes } : {}),
    ...(result.view !== undefined ? { view: result.view } : {}),
    ...(result.canonHashes !== undefined ? { canonHashes: result.canonHashes } : {}),
    ...(result.rawHashes !== undefined ? { rawHashes: result.rawHashes } : {}),
  };
}

export async function hashesFor(content: string, options?: HashOptions): Promise<string[]> {
  return (await hashesForDetailed(content, options, false)).hashes;
}

/**
 * `hashesFor` plus the alignment/cache extras as an explicit return (retired anchors, digests,
 * inherited line identities, the cache-hit view). `wantView` is internal: the plain `hashesFor`
 * projection never needs the decoded view, so it reads through `get`; a detailed caller asks for
 * the edges it will actually reuse.
 */
export async function hashesForDetailed(
  content: string,
  options?: HashOptions,
  wantView = true,
): Promise<HashesForResult> {
  await initHasher();
  const path = options?.path ?? "";
  const pathSeed = xxh32(canonicalAnchorPath(path));
  const prior = options?.prior;
  const persist = options?.persist ?? true;
  const snapshotIO = options?.snapshotIO;
  const precomputedHash = currentEpochSnapshotHash(options?.snapshotHash);
  const snapshotHashHolder = options?.snapshotHashHolder;
  // Ref: docs/spec/content-addressed-line-identity-mvcc.md — verified token checksum reused for the upsert key only because the registry binds it to this holder's exact content string.
  let checksumCache: string | undefined =
    precomputedHash !== undefined
      ? verifiedSnapshotChecksum(snapshotHashHolder, content, precomputedHash)
      : undefined;
  const checksumFor = (): string => {
    if (checksumCache === undefined) {
      checksumCache = contentChecksum(content);
      if (snapshotHashHolder !== undefined)
        registerSnapshotChecksum(snapshotHashHolder, content, checksumCache);
    }
    return checksumCache;
  };
  const lineCount = (): number =>
    options?.lines !== undefined ? options.lines.length : splitLines(content).length;
  const upsertOptions: HashSnapshotUpsertOptions = {
    retireLeases: options?.retireLeases === true,
    ...(options?.lines !== undefined ? { lines: options.lines } : {}),
  };

  if (prior) {
    const newHashes = mapStableHashes(
      prior.content,
      prior.hashes,
      content,
      pathSeed,
      prior.removedHashes,
      options?.blockedHashes,
    );
    if (persist && snapshotIO) {
      try {
        await snapshotIO.upsert(
          path,
          checksumFor(),
          lineCount(),
          newHashes,
          content,
          upsertOptions,
        );
      } catch (error) {
        reportDiagnostic("hashline", "Failed to persist hash snapshot:", error);
      }
    }
    return { hashes: newHashes, retiredHashes: [] };
  }

  let hitView: LoadedSnapshotView | undefined;
  let cached: string[] | undefined;
  if (snapshotIO) {
    const hit = await lookupSnapshotHit(
      snapshotIO,
      path,
      content,
      persist,
      precomputedHash,
      snapshotHashHolder,
      lineCount(),
      wantView,
    );
    if (hit) {
      cached = hit.anchors;
      hitView = hit.view;
      if (hit.checksum !== undefined) checksumCache = hit.checksum;
    }
  }
  if (cached && cached.length === lineCount()) {
    const viewDigests = wantView && hitView !== undefined ? hitView.digests() : undefined;
    if (persist && snapshotIO) {
      try {
        await snapshotIO.upsert(path, checksumFor(), lineCount(), cached, content, {
          ...upsertOptions,
          ...(hitView !== undefined ? { snapshotView: hitView } : {}),
        });
      } catch (error) {
        reportDiagnostic("hashline", "Failed to re-adopt hash snapshot:", error);
      }
    }
    let hitLineIds: (number | null)[] | undefined;
    if (hitView !== undefined) {
      const ids = hitView.lineIds();
      const lineIds: (number | null)[] = [];
      lineIds.length = ids.length;
      for (let i = 0; i < ids.length; i++) lineIds[i] = ids[i]!;
      hitLineIds = lineIds;
    }
    return {
      hashes: cached,
      retiredHashes: [],
      ...(viewDigests?.canonHashes !== undefined ? { canonHashes: viewDigests.canonHashes } : {}),
      ...(viewDigests?.rawHashes !== undefined ? { rawHashes: viewDigests.rawHashes } : {}),
      ...(hitLineIds !== undefined ? { lineIds: hitLineIds } : {}),
      ...(hitView !== undefined ? { view: hitView } : {}),
    };
  }

  const latest = await readLatestLineage(snapshotIO, path);
  const aligned =
    latest && latest.length > 0
      ? alignToLatestLineage(content, latest, pathSeed, options?.blockedHashes, options?.lines)
      : undefined;
  const newHashes =
    aligned?.hashes ?? fileScopedHashes(content, pathSeed, options?.blockedHashes, options?.lines);
  if (persist && snapshotIO) {
    try {
      await snapshotIO.upsert(
        path,
        checksumFor(),
        lineCount(),
        newHashes,
        content,
        aligned !== undefined
          ? { ...upsertOptions, canonHashes: aligned.canonHashes, rawHashes: aligned.rawHashes }
          : upsertOptions,
        aligned?.lineIds,
      );
    } catch (error) {
      reportDiagnostic("hashline", "Failed to persist hash snapshot:", error);
    }
  }
  return {
    hashes: newHashes,
    retiredHashes: aligned?.retiredHashes ?? [],
    ...(aligned !== undefined
      ? {
          canonHashes: aligned.canonHashes,
          rawHashes: aligned.rawHashes,
          lineIds: aligned.lineIds,
        }
      : {}),
  };
}

/**
 * Fresh file-scoped allocation with no store read, so it CANNOT align against the prior lineage: after an external
 * rewrite it re-allocates top to bottom and a duplicate can take its deleted twin's anchor. Async `hashesFor` is
 * the only aligned path; callers that hold a store must use it (the walk carries the same alignment through
 * `anchorsForWalk`).
 *
 * Documented divergence from T2: no lineage means no prior run and no `raw_hash`, so `carryHomogeneousRuns` has no
 * raw evidence to carry from — a homogeneous duplicate run gets no ordinal carry here, the same anchors as before
 * T2, never a different one.
 */
export function hashesForSync(
  content: string,
  path: string,
  blockedHashes?: ReadonlySet<string>,
): string[] {
  return fileScopedHashes(content, xxh32(canonicalAnchorPath(path)), blockedHashes);
}

export function contentOnlyHashes(content: string, blockedHashes?: ReadonlySet<string>): string[] {
  return lineHashesPure(content, blockedHashes);
}

export function fileHashesFor(
  path: string,
  content: string,
  blockedHashes?: ReadonlySet<string>,
): string[] {
  return hashesForSync(content, path, blockedHashes);
}

export async function lineHashes(
  content: string,
  path?: string,
  previous?: { content: string; hashes: string[]; removedHashes?: Set<string> },
  io?: HashSnapshotIO,
  persist?: boolean,
  blockedHashes?: ReadonlySet<string>,
): Promise<string[]> {
  if (path === undefined) return contentOnlyHashes(content, blockedHashes);
  return hashesFor(content, {
    path,
    ...(previous !== undefined ? { prior: previous } : {}),
    persist: persist ?? true,
    ...(io !== undefined ? { snapshotIO: io } : {}),
    ...(blockedHashes !== undefined ? { blockedHashes } : {}),
  });
}
