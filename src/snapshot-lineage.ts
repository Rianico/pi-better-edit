/**
 * Packed snapshot lineage: one fixed-width 16-byte record per line — `line_id` (uint32 LE),
 * `canon_hash` (uint32 LE), `raw_hash` (uint32 LE), and four ASCII anchor bytes. The high bit of
 * the anchor's first byte records an absent legacy `raw_hash` (no raw evidence), keeping every
 * record exactly 16 bytes. Once written, one snapshot's records are immutable. A read selects the
 * snapshot's single packed BLOB and decodes only the requested line slice in JS; there is no SQL
 * `substr` slice fetch.
 */
import type { DatabaseSync } from "node:sqlite";
import { isAnchorCode, isAnchorSpelling } from "./hashline/alphabet.js";
import { reportDiagnostic } from "./diagnostics.js";
import { SERVED_MAX_LINES } from "./constants.js";

export const SNAPSHOT_LINEAGE_BYTES_PER_LINE = 16;

const ANCHOR_OFFSET = 12;
const NO_RAW_HASH_BIT = 0x80;
const ANCHOR_MASK = 0x7f;

/**
 * SAFETY: the persisted format and every decoder are little-endian (DataView
 * `getUint32(..., true)`); the Uint32Array fast path writes host-order words,
 * so it is only correct on a little-endian host. Big-endian hosts fall back
 * to the DataView LE branch in `encodeLineageColumns`.
 */
const HOST_LITTLE_ENDIAN: boolean = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
interface SnapshotLineageLine {
  lineId: number;
  canonHash: number;
  rawHash: number | null;
  anchor: string;
}

export interface DecodedSnapshotLineageLine extends SnapshotLineageLine {
  lineNumber: number;
}

const VALIDATED_SNAPSHOT_LINEAGE_BRAND: unique symbol = Symbol("validated-snapshot-lineage");

/** A validated packed lineage bound to the snapshot row it was read from. */
export interface ValidatedSnapshotLineage {
  readonly bytes: Uint8Array;
  readonly lineCount: number;
  readonly snapshotId: number;
  readonly snapshotHash: string;
  readonly [VALIDATED_SNAPSHOT_LINEAGE_BRAND]: true;
}

interface BoundSnapshotLineage {
  readonly bytes: Uint8Array;
  readonly lineCount: number;
  readonly snapshotId: number;
  readonly snapshotHash: string;
}

const boundSnapshotLineages = new WeakMap<object, BoundSnapshotLineage>();

function boundLineageOf(value: unknown): BoundSnapshotLineage | null {
  if (typeof value !== "object" || value === null) return null;
  const record = boundSnapshotLineages.get(value);
  if (record === undefined) return null;
  if (!Object.isFrozen(value)) return null;
  const view = value as Record<PropertyKey, unknown>;
  if (view[VALIDATED_SNAPSHOT_LINEAGE_BRAND] !== true) return null;
  if (
    view.snapshotId !== record.snapshotId ||
    view.snapshotHash !== record.snapshotHash ||
    view.lineCount !== record.lineCount
  ) {
    return null;
  }
  return record;
}

export interface DecodedSnapshotLineageId {
  lineNumber: number;
  lineId: number;
}

function asBytes(blob: Uint8Array | ArrayBuffer | null | undefined): Uint8Array {
  if (blob === null || blob === undefined) return new Uint8Array(0);
  if (blob instanceof Uint8Array) return blob;
  return new Uint8Array(blob);
}

function requireUint32(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} must be a uint32, got ${String(value)}`);
  }
  return value >>> 0;
}

/**
 * Validate one persisted packed lineage BLOB against the snapshot row's `line_count`: exact
 * `line_count * 16` bytes, and every record's four anchor bytes are production anchor spellings
 * (byte 0 after clearing the NO_RAW flag, bytes 1-3 unmasked). Returns the bytes view only when
 * valid; `null` means fail closed before any decoder allocation.
 */
/**
 * SAFETY: true when `bytes` views a detached buffer. A detached view reports
 * `byteLength` 0, so a zero-line check alone would pass it and every later
 * DataView construction would throw; probing DataView construction (which
 * throws TypeError on a detached buffer) fails closed instead.
 */
function isDetachedBytes(bytes: Uint8Array): boolean {
  try {
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return false;
  } catch {
    return true;
  }
}

function validatedLineageBytes(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  if (blob === null || blob === undefined) return null;
  if (!Number.isSafeInteger(lineCount) || lineCount < 0) return null;
  const expectedBytes = lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  if (!Number.isSafeInteger(expectedBytes)) return null;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  return bytes.byteLength === expectedBytes && !isDetachedBytes(bytes) ? bytes : null;
}

export function validateSnapshotLineageBlob(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  const bytes = validatedLineageBytes(blob, lineCount);
  if (bytes === null) return null;
  for (
    let offset = ANCHOR_OFFSET;
    offset < bytes.byteLength;
    offset += SNAPSHOT_LINEAGE_BYTES_PER_LINE
  ) {
    const first = bytes[offset]!;
    if (
      !isAnchorCode(first & ANCHOR_MASK) ||
      !isAnchorCode(bytes[offset + 1]!) ||
      !isAnchorCode(bytes[offset + 2]!) ||
      !isAnchorCode(bytes[offset + 3]!)
    ) {
      return null;
    }
  }
  return bytes;
}

const checkedSnapshotLineageBytes = new WeakSet<Uint8Array>();

function encodeLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
  checked: boolean,
): Uint8Array {
  const lineCount = anchors.length;
  if (lineIds.length !== lineCount || canonHashes.length !== lineCount) {
    throw new Error("snapshot lineage columns must carry one lineId and canonHash per anchor");
  }
  if (rawHashes !== null && rawHashes.length !== lineCount) {
    throw new Error("snapshot lineage raw hashes must carry one entry per anchor");
  }
  const bytes = new Uint8Array(lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  const words =
    HOST_LITTLE_ENDIAN && bytes.byteOffset % 4 === 0 && bytes.byteLength % 4 === 0
      ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
      : null;
  const view =
    words === null ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  for (let index = 0; index < lineCount; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    const lineId = requireUint32(lineIds[index]!, "lineId");
    const canonHash = requireUint32(canonHashes[index]!, "canonHash");
    const rawValue = rawHashes === null ? null : rawHashes[index]!;
    const rawHash = rawValue === null ? null : requireUint32(rawValue, "rawHash");
    const anchor = anchors[index]!;
    if (anchor.length !== 4) {
      throw new Error(`anchor must be 4 ASCII characters, got ${JSON.stringify(anchor)}`);
    }
    const c0 = anchor.charCodeAt(0);
    const c1 = anchor.charCodeAt(1);
    const c2 = anchor.charCodeAt(2);
    const c3 = anchor.charCodeAt(3);
    if (checked) {
      if (!isAnchorCode(c0) || !isAnchorCode(c1) || !isAnchorCode(c2) || !isAnchorCode(c3)) {
        throw new Error(
          `anchor must be a production anchor spelling, got ${JSON.stringify(anchor)}`,
        );
      }
    } else if (c0 > 0x7f || c1 > 0x7f || c2 > 0x7f || c3 > 0x7f) {
      throw new Error(`anchor must be ASCII, got ${JSON.stringify(anchor)}`);
    }
    let anchorWord = (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) >>> 0;
    if (rawHash === null) anchorWord |= NO_RAW_HASH_BIT;
    if (words !== null) {
      const base = index * 4;
      words[base] = lineId;
      words[base + 1] = canonHash;
      words[base + 2] = rawHash ?? 0;
      words[base + 3] = anchorWord;
    } else {
      view!.setUint32(offset, lineId, true);
      view!.setUint32(offset + 4, canonHash, true);
      view!.setUint32(offset + 8, rawHash ?? 0, true);
      view!.setUint32(offset + ANCHOR_OFFSET, anchorWord, true);
    }
  }
  return bytes;
}

export function encodeSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
): Uint8Array {
  return encodeLineageColumns(anchors, lineIds, canonHashes, rawHashes, false);
}

/**
 * SAFETY: like `encodeSnapshotLineageColumns`, but every anchor is checked
 * against `isAnchorCode` during encode and the returned bytes are stamped
 * in a module-private registry, so `bindCheckedSnapshotLineage` can bind
 * them with zero re-validation and zero copy. Unchecked encodes are never
 * stamped and can never be bound through the checked path. The stamp is
 * removed by a successful bind (one-shot): checked bytes bind at most
 * once. Prefer `encodeAndBindCheckedSnapshotLineageColumns`, where the
 * encoded bytes never escape to the caller at all.
 */
export function encodeCheckedSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
): Uint8Array {
  const bytes = encodeLineageColumns(anchors, lineIds, canonHashes, rawHashes, true);
  checkedSnapshotLineageBytes.add(bytes);
  return bytes;
}

function makeBoundLineage(
  internalBytes: Uint8Array,
  lineCount: number,
  snapshotId: number,
  snapshotHash: string,
): ValidatedSnapshotLineage {
  const view = {
    lineCount,
    snapshotId,
    snapshotHash,
    [VALIDATED_SNAPSHOT_LINEAGE_BRAND]: true as const,
    get bytes(): Uint8Array {
      return internalBytes.slice();
    },
  };
  Object.freeze(view);
  const lineage = view as ValidatedSnapshotLineage;
  boundSnapshotLineages.set(lineage, { bytes: internalBytes, lineCount, snapshotId, snapshotHash });
  return lineage;
}
/**
 * SAFETY: validates a snapshot identity for a checked bind, throwing (fail
 * closed) on any non-object or invalid field.
 */
function requireSnapshotIdentity(identity: { snapshotId: number; snapshotHash: string }): {
  snapshotId: number;
  snapshotHash: string;
} {
  if (typeof identity !== "object" || identity === null) {
    throw new Error("bindCheckedSnapshotLineage requires a snapshot identity");
  }
  const { snapshotId, snapshotHash } = identity;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) {
    throw new Error(`snapshotId must be a non-negative safe integer, got ${String(snapshotId)}`);
  }
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) {
    throw new Error("bindCheckedSnapshotLineage requires a non-empty snapshotHash");
  }
  return { snapshotId, snapshotHash };
}

/**
 * SAFETY: shared checked-bind core. Callers have already proven the bytes
 * were minted by `encodeCheckedSnapshotLineageColumns` (module-private
 * registry), so anchor membership is not re-scanned — zero re-validation,
 * zero copy. Identity, line-count, and detached-buffer checks still fail
 * closed. A successful bind consumes the registry stamp (one-shot).
 */
function bindCheckedBytes(
  bytes: Uint8Array,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): ValidatedSnapshotLineage {
  const { snapshotId, snapshotHash } = requireSnapshotIdentity(identity);
  if (
    !Number.isSafeInteger(lineCount) ||
    lineCount < 0 ||
    bytes.byteLength !== lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE
  ) {
    throw new Error(
      `bindCheckedSnapshotLineage lineCount ${String(lineCount)} does not match ${bytes.byteLength} checked bytes`,
    );
  }
  if (isDetachedBytes(bytes)) {
    throw new Error("bindCheckedSnapshotLineage requires non-detached checked bytes");
  }
  checkedSnapshotLineageBytes.delete(bytes);
  return makeBoundLineage(bytes, lineCount, snapshotId, snapshotHash);
}

/**
 * SAFETY: binds bytes minted by `encodeCheckedSnapshotLineageColumns` to a
 * snapshot identity with zero re-validation and zero buffer copy — the
 * anchor membership the bind normally re-scans was enforced at encode time
 * and object identity is proven by the module-private registry. A foreign
 * or unchecked buffer, a mismatched `lineCount`, a detached buffer, or an
 * invalid identity throws (fail closed). The bind is one-shot: the
 * registry stamp is consumed on success, so the same bytes can never be
 * re-bound to another identity. Callers must not mutate the bytes after
 * binding; prefer `encodeAndBindCheckedSnapshotLineageColumns`, where no
 * mutable reference escapes.
 */
export function bindCheckedSnapshotLineage(
  bytes: Uint8Array,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): ValidatedSnapshotLineage {
  if (!(bytes instanceof Uint8Array) || !checkedSnapshotLineageBytes.has(bytes)) {
    throw new Error(
      "bindCheckedSnapshotLineage requires bytes produced by encodeCheckedSnapshotLineageColumns",
    );
  }
  return bindCheckedBytes(bytes, lineCount, identity);
}

/**
 * SAFETY: the primary checked encode+bind path. Encodes with full anchor
 * validation, hands the bytes synchronously to `persist` (which must use
 * them immediately — e.g. pass them to SQLite — and must not retain or
 * mutate them), then binds them to the identity `persist` returns with
 * zero re-validation and zero copy: the bound view shares the internal
 * buffer and no mutable reference escapes to the caller. `persist`
 * returning `null` (e.g. an insert conflict) yields `null` and nothing is
 * bound. The registry stamp is always consumed, so the encoded bytes can
 * never be bound again through `bindCheckedSnapshotLineage`.
 */
export function encodeAndBindCheckedSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number | null> | null,
  persist: (bytes: Uint8Array) => { snapshotId: number; snapshotHash: string } | null,
): ValidatedSnapshotLineage | null {
  const bytes = encodeCheckedSnapshotLineageColumns(anchors, lineIds, canonHashes, rawHashes);
  let identity: { snapshotId: number; snapshotHash: string } | null;
  try {
    identity = persist(bytes);
  } finally {
    checkedSnapshotLineageBytes.delete(bytes);
  }
  if (identity === null) return null;
  const { snapshotId, snapshotHash } = requireSnapshotIdentity(identity);
  if (isDetachedBytes(bytes)) {
    throw new Error("encodeAndBindCheckedSnapshotLineageColumns requires non-detached bytes");
  }
  return makeBoundLineage(bytes, anchors.length, snapshotId, snapshotHash);
}

/**
 * Validates one persisted packed lineage BLOB and binds it to the snapshot row identity it was
 * read from. The bytes are copied so later mutation of the source blob cannot alter the validated
 * view, the wrapper is frozen, and only helpers holding this module's private brand accept it.
 */
export function prepareSnapshotLineage(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): ValidatedSnapshotLineage | null {
  if (typeof identity !== "object" || identity === null) return null;
  const { snapshotId, snapshotHash } = identity;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) return null;
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) return null;
  const validated = validateSnapshotLineageBlob(blob, lineCount);
  if (validated === null) return null;
  const internalBytes = new Uint8Array(validated.byteLength);
  internalBytes.set(validated);
  return makeBoundLineage(internalBytes, lineCount, snapshotId, snapshotHash);
}

/**
 * Immutable byte-backed view of one committed snapshot's packed lineage (#453): the raw
 * 16-byte/line records stay behind this module, `bytes` slices on access (no external
 * mutation can reach the internal buffer), and anchors/ids/digests decode lazily per
 * record or in one cached pass — callers thread this single view instead of re-decoding
 * the BLOB at every seam. `rawHashAt` is `null` on a legacy row with no raw evidence.
 */
export interface LoadedSnapshotView {
  readonly snapshotId: number;
  readonly snapshotHash: string;
  readonly lineCount: number;
  readonly bytes: Uint8Array;
  anchorAt(index: number): string;
  lineIdAt(index: number): number;
  canonHashAt(index: number): number;
  rawHashAt(index: number): number | null;
  anchors(): string[];
  lineIds(): Uint32Array;
  /** One pass over the records; `rawHashes` is `undefined` when any row lacks raw evidence. */
  digests(): { canonHashes: Uint32Array; rawHashes: Uint32Array | undefined };
  entries(): DecodedSnapshotLineageLine[];
}

/**
 * Row-bound provenance for loaded views (#453 round-3): `rowBoundLoadedViewMeta` returns the
 * `{path, snapshotId, snapshotHash}` recorded only by `makeLoadedSnapshotViewFromRow`, the
 * internal constructor the store uses with a committed row it actually read. Views from
 * `loadedSnapshotViewFromBlob` (or spoofs) carry no row brand, so skip/identity consumers
 * must require row-bound meta, never structural fields.
 */

/** The committed-row identity a row-bound view was minted from. */
export interface RowBoundLoadedViewMeta {
  readonly path: string;
  readonly snapshotId: number;
  readonly snapshotHash: string;
}

const rowBoundLoadedViewMetas = new WeakMap<object, RowBoundLoadedViewMeta>();
/** Private provenance record for every genuine loaded view (#454): only
 * `makeLoadedSnapshotView` registers here, so a structural spoof cannot pass. */
const loadedViewRecords = new WeakMap<object, BoundSnapshotLineage>();

/**
 * The row-bound meta for a view minted from a committed store row, or `null` for every other
 * view (caller-minted via `loadedSnapshotViewFromBlob`, or a spoof). Provenance consumers
 * (snapshot-store skip/identity seams, finalize) gate on this, never on structural fields.
 */
export function rowBoundLoadedViewMeta(
  view: LoadedSnapshotView | undefined | null,
): RowBoundLoadedViewMeta | null {
  if (typeof view !== "object" || view === null) return null;
  return rowBoundLoadedViewMetas.get(view) ?? null;
}

function makeLoadedSnapshotView(
  record: BoundSnapshotLineage,
  rowMeta?: RowBoundLoadedViewMeta,
): LoadedSnapshotView {
  const { bytes, lineCount, snapshotId, snapshotHash } = record;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let idsCache: Uint32Array | undefined;
  let digestsCache: { canonHashes: Uint32Array; rawHashes: Uint32Array | undefined } | undefined;
  let anchorsCache: string[] | undefined;
  const at = (index: number): number => {
    if (!Number.isInteger(index) || index < 0 || index >= lineCount) {
      throw new Error(`snapshot lineage index ${index} out of range for ${lineCount} lines`);
    }
    return index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  };
  const loaded: LoadedSnapshotView = {
    snapshotId,
    snapshotHash,
    lineCount,
    get bytes(): Uint8Array {
      return bytes.slice();
    },
    anchorAt: (index) => {
      const offset = at(index) + ANCHOR_OFFSET;
      return String.fromCharCode(
        bytes[offset]! & ANCHOR_MASK,
        bytes[offset + 1]!,
        bytes[offset + 2]!,
        bytes[offset + 3]!,
      );
    },
    lineIdAt: (index) => view.getUint32(at(index), true),
    canonHashAt: (index) => view.getUint32(at(index) + 4, true),
    rawHashAt: (index) => {
      const offset = at(index);
      return (bytes[offset + ANCHOR_OFFSET]! & NO_RAW_HASH_BIT) !== 0
        ? null
        : view.getUint32(offset + 8, true);
    },
    anchors: () => {
      anchorsCache ??= Array.from({ length: lineCount }, (_, index) =>
        String.fromCharCode(
          bytes[index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET]! & ANCHOR_MASK,
          bytes[index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET + 1]!,
          bytes[index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET + 2]!,
          bytes[index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET + 3]!,
        ),
      );
      return [...anchorsCache];
    },
    lineIds: () => {
      idsCache ??= Uint32Array.from({ length: lineCount }, (_, index) =>
        view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE, true),
      );
      return Uint32Array.from(idsCache);
    },
    digests: () => {
      if (digestsCache === undefined) {
        const canonHashes = new Uint32Array(lineCount);
        const rawHashes = new Uint32Array(lineCount);
        let rawMissing = false;
        for (let index = 0; index < lineCount; index++) {
          const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
          canonHashes[index] = view.getUint32(offset + 4, true);
          if ((bytes[offset + ANCHOR_OFFSET]! & NO_RAW_HASH_BIT) !== 0) rawMissing = true;
          else rawHashes[index] = view.getUint32(offset + 8, true);
        }
        digestsCache = { canonHashes, rawHashes: rawMissing ? undefined : rawHashes };
      }
      return {
        canonHashes: Uint32Array.from(digestsCache.canonHashes),
        rawHashes:
          digestsCache.rawHashes === undefined
            ? undefined
            : Uint32Array.from(digestsCache.rawHashes),
      };
    },
    entries: () => decodeAllLinesInBytes(bytes, lineCount),
  };
  Object.freeze(loaded);
  loadedViewRecords.set(loaded, record);
  if (rowMeta !== undefined) rowBoundLoadedViewMetas.set(loaded, Object.freeze({ ...rowMeta }));
  return loaded;
}
/**
 * Validates one persisted BLOB (exact length + anchor spellings) and copies it into private
 * backing bytes, so later caller mutation of `blob` cannot reach the view or its lazy caches.
 * The view carries NO row-bound brand: the caller-supplied identity is a claim, not provenance,
 * so skip/identity consumers must reject it (`rowBoundLoadedViewMeta` returns `null`).
 */
export function loadedSnapshotViewFromBlob(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  identity: { snapshotId: number; snapshotHash: string },
): LoadedSnapshotView | null {
  if (typeof identity !== "object" || identity === null) return null;
  const { snapshotId, snapshotHash } = identity;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) return null;
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) return null;
  const validated = validateSnapshotLineageBlob(blob, lineCount);
  if (validated === null) return null;
  const internalBytes = validated.slice();
  return makeLoadedSnapshotView({ bytes: internalBytes, lineCount, snapshotId, snapshotHash });
}

/**
 * The ONLY row-bound constructor (#453 round-3): mints a view stamped with the committed
 * row's `{path, snapshotId, snapshotHash}`. Internal-exported for the snapshot store's lookup
 * paths (`getSnapshotView`); calling it with an identity the caller did not read from a
 * committed row would forge provenance, so production callers must pass a row they read.
 */
export function makeLoadedSnapshotViewFromRow(row: {
  path: string;
  snapshotId: number;
  snapshotHash: string;
  lineCount: number;
  lineage: Uint8Array | ArrayBuffer | null | undefined;
}): LoadedSnapshotView | null {
  const { path, snapshotId, snapshotHash, lineCount } = row;
  if (typeof path !== "string" || path.length === 0) return null;
  if (!Number.isSafeInteger(snapshotId) || snapshotId < 0) return null;
  if (typeof snapshotHash !== "string" || snapshotHash.length === 0) return null;
  const validated = validateSnapshotLineageBlob(row.lineage, lineCount);
  if (validated === null) return null;
  const internalBytes = validated.slice();
  return makeLoadedSnapshotView(
    { bytes: internalBytes, lineCount, snapshotId, snapshotHash },
    { path, snapshotId, snapshotHash },
  );
}

/** True only for a prepared bound lineage whose identity equals the given snapshot row. */
export function validatedSnapshotLineageMatches(
  lineage: ValidatedSnapshotLineage,
  snapshotId: number,
  snapshotHash: string,
): boolean {
  const record = boundLineageOf(lineage);
  return (
    record !== null && record.snapshotId === snapshotId && record.snapshotHash === snapshotHash
  );
}

function lineIdsPresentInBytes(
  bytes: Uint8Array,
  lineCount: number,
  ids: ReadonlySet<number>,
): Set<number> {
  const found = new Set<number>();
  if (ids.size === 0) return found;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let remaining = ids.size;
  let offset = 0;
  for (let index = 0; index < lineCount; index++, offset += SNAPSHOT_LINEAGE_BYTES_PER_LINE) {
    const id = view.getUint32(offset, true);
    if (!ids.has(id) || found.has(id)) continue;
    found.add(id);
    remaining -= 1;
    if (remaining === 0) return found;
  }
  return found;
}

export function snapshotLineageLineIdsPresentIn(
  lineage: ValidatedSnapshotLineage,
  ids: ReadonlySet<number>,
): Set<number> {
  const record = boundLineageOf(lineage);
  if (record === null) return new Set<number>();
  return lineIdsPresentInBytes(record.bytes, record.lineCount, ids);
}

export function snapshotLineageLineIdsPresent(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  ids: ReadonlySet<number>,
): Set<number> {
  if (ids.size === 0) return new Set<number>();
  const bytes = validateSnapshotLineageBlob(blob, lineCount);
  if (bytes === null) return new Set<number>();
  return lineIdsPresentInBytes(bytes, lineCount, ids);
}

export function snapshotLineageRangeLineIdsPresent(
  rangeBytes: Uint8Array | ArrayBuffer | null | undefined,
  ids: ReadonlySet<number>,
): Set<number> {
  if (ids.size === 0) return new Set<number>();
  const bytes = asBytes(rangeBytes);
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) return new Set<number>();
  return lineIdsPresentInBytes(bytes, bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE, ids);
}

function decodeLine(
  bytes: Uint8Array,
  view: DataView,
  lineNumber: number,
  offset: number,
): DecodedSnapshotLineageLine {
  const firstAnchorByte = bytes[offset + ANCHOR_OFFSET]!;
  const rawMissing = (firstAnchorByte & NO_RAW_HASH_BIT) !== 0;
  return {
    lineNumber,
    lineId: view.getUint32(offset, true),
    canonHash: view.getUint32(offset + 4, true),
    rawHash: rawMissing ? null : view.getUint32(offset + 8, true),
    anchor: String.fromCharCode(
      firstAnchorByte & ANCHOR_MASK,
      bytes[offset + ANCHOR_OFFSET + 1]!,
      bytes[offset + ANCHOR_OFFSET + 2]!,
      bytes[offset + ANCHOR_OFFSET + 3]!,
    ),
  };
}

function recordCountOf(bytes: Uint8Array): number {
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) {
    throw new Error(
      `snapshot lineage blob length ${bytes.byteLength} is not a multiple of ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}`,
    );
  }
  return bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
}

function decodeAllLinesInBytes(bytes: Uint8Array, count: number): DecodedSnapshotLineageLine[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lines: DecodedSnapshotLineageLine[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    lines[index] = decodeLine(bytes, view, index + 1, index * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  }
  return lines;
}

export function decodeSnapshotLineage(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  return decodeAllLinesInBytes(bytes, recordCountOf(bytes));
}

export function decodeSnapshotLineageValidated(
  lineage: ValidatedSnapshotLineage,
): DecodedSnapshotLineageLine[] {
  const record = boundLineageOf(lineage);
  if (record === null) return [];
  return decodeAllLinesInBytes(record.bytes, record.lineCount);
}

function decodeLinesInBytes(
  bytes: Uint8Array,
  lineCount: number,
  lineNumbers: readonly number[],
): DecodedSnapshotLineageLine[] {
  const unique = [...new Set(lineNumbers)]
    .filter(
      (lineNumber) => Number.isInteger(lineNumber) && lineNumber >= 1 && lineNumber <= lineCount,
    )
    .sort((left, right) => left - right);
  if (unique.length === 0) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lines = Array.from<DecodedSnapshotLineageLine>({ length: unique.length });
  for (let index = 0; index < unique.length; index++) {
    const lineNumber = unique[index]!;
    lines[index] = decodeLine(
      bytes,
      view,
      lineNumber,
      (lineNumber - 1) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return lines;
}

export function decodeSnapshotLineageLinesIn(
  lineage: ValidatedSnapshotLineage,
  lineNumbers: readonly number[],
): DecodedSnapshotLineageLine[] {
  const record = boundLineageOf(lineage);
  if (record === null) return [];
  return decodeLinesInBytes(record.bytes, record.lineCount, lineNumbers);
}

export function decodeSnapshotLineageLines(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineNumbers: readonly number[],
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  const count = recordCountOf(bytes);
  return decodeLinesInBytes(bytes, count, lineNumbers);
}

export function decodeSnapshotLineageRange(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  fromLine: number,
  toLine: number,
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = recordCountOf(bytes);
  const start = Math.max(1, fromLine);
  const end = Math.min(count, toLine);
  if (start > end) return [];
  const lines: DecodedSnapshotLineageLine[] = Array.from({ length: end - start + 1 });
  for (let lineNumber = start; lineNumber <= end; lineNumber++) {
    lines[lineNumber - start] = decodeLine(
      bytes,
      view,
      lineNumber,
      (lineNumber - 1) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return lines;
}

export function decodeSnapshotLineageAnchors(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): string[] {
  const bytes = asBytes(blob);
  const count = recordCountOf(bytes);
  const anchors: string[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    anchors[index] = String.fromCharCode(
      bytes[offset]! & ANCHOR_MASK,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
  }
  return anchors;
}

/**
 * True when `blob`'s packed anchors equal `anchors` record-for-record, compared byte-wise
 * (first byte masked like `decodeSnapshotLineageAnchors`) instead of decoding every anchor
 * string to compare them (#453 round-3 follow-up: materialize adoption).
 */
export function snapshotLineageAnchorsMatch(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  anchors: readonly string[],
): boolean {
  const bytes = asBytes(blob);
  if (bytes.byteLength !== anchors.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return false;
  for (let index = 0; index < anchors.length; index++) {
    const anchor = anchors[index]!;
    if (anchor.length !== 4) return false;
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    if (
      (bytes[offset]! & ANCHOR_MASK) !== anchor.charCodeAt(0) ||
      bytes[offset + 1]! !== anchor.charCodeAt(1) ||
      bytes[offset + 2]! !== anchor.charCodeAt(2) ||
      bytes[offset + 3]! !== anchor.charCodeAt(3)
    )
      return false;
  }
  return true;
}

/**
 * True when `values` is exactly the duplicate-resolved mirror of `blob`'s packed anchors
 * (the served-mirror dedup: an anchor keeps only its last position), compared word-wise
 * over the packed records — no anchor strings built, no row objects, no deduped array.
 * This is the dense-binding predicate for already-materialized mirror values (#455).
 */
export function snapshotLineageDedupedMirrorEquals(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  values: readonly (string | null)[],
): boolean {
  const bytes = asBytes(blob);
  if (bytes.byteLength !== values.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return false;
  const count = values.length;
  if (count === 0) return true;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wordAt = (index: number): number =>
    view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET, true) &
    ~NO_RAW_HASH_BIT;
  const lastIndexByWord = new Map<number, number>();
  for (let index = 0; index < count; index++) lastIndexByWord.set(wordAt(index), index);
  for (let index = 0; index < count; index++) {
    const value = values[index];
    const isLast = lastIndexByWord.get(wordAt(index)) === index;
    if (value === null || value === undefined) {
      if (isLast) return false;
      continue;
    }
    if (!isLast || value.length !== 4) return false;
    const word =
      (value.charCodeAt(0) |
        (value.charCodeAt(1) << 8) |
        (value.charCodeAt(2) << 16) |
        (value.charCodeAt(3) << 24)) >>>
      0;
    if (word !== wordAt(index)) return false;
  }
  return true;
}

/**
 * The duplicate-resolved anchors of `blob` absent from `keep`, in scan order — the displaced
 * set a dense re-bind retires, computed over packed words without materializing the old
 * mirror array or its dedup map of strings (#455).
 */
export function snapshotLineageDisplacedAnchors(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  keep: ReadonlySet<string>,
): string[] {
  const bytes = asBytes(blob);
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) return [];
  const count = bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wordAt = (index: number): number =>
    view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET, true) &
    ~NO_RAW_HASH_BIT;
  const lastIndexByWord = new Map<number, number>();
  for (let index = 0; index < count; index++) lastIndexByWord.set(wordAt(index), index);
  const displaced: string[] = [];
  for (let index = 0; index < count; index++) {
    if (lastIndexByWord.get(wordAt(index)) !== index) continue;
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    const anchor = String.fromCharCode(
      bytes[offset]! & ANCHOR_MASK,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    if (!keep.has(anchor)) displaced.push(anchor);
  }
  return displaced;
}

/**
 * The packed anchor word of one anchor spelling (first byte masked like the decoders), or
 * `null` for a malformed spelling. Lets a caller membership-test packed lineage words
 * without building a `Set` of anchor strings (#455 round-2).
 */
export function anchorWordOf(anchor: string): number | null {
  if (anchor.length !== 4) return null;
  return (
    ((anchor.charCodeAt(0) & ANCHOR_MASK) |
      (anchor.charCodeAt(1) << 8) |
      (anchor.charCodeAt(2) << 16) |
      (anchor.charCodeAt(3) << 24)) >>>
    0
  );
}

/**
 * SAFETY: the packed anchor words of a VALIDATED `blob`, or `null` when it is not a
 * well-formed lineage at all — never a partial/garbage scan. Lets undo compute its
 * displaced set (`current \ restored`) by word membership over the current anchors it
 * already holds, without a full `Set<string>` of the restored side (#455 round-2).
 */
export function snapshotLineageAnchorWords(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): Set<number> | null {
  const bytes = asBytes(blob);
  if (bytes.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) return null;
  const count = bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  if (validateSnapshotLineageBlob(bytes, count) === null) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Set<number>();
  for (let index = 0; index < count; index++) {
    words.add(
      view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET, true) &
        ~NO_RAW_HASH_BIT,
    );
  }
  return words;
}

/**
 * Streams a validated lineage record-by-record (#455): the caller folds records into its own
 * index (e.g. last row per anchor for lease grants) instead of allocating the full decoded
 * row-object array first. Records arrive in line order; `anchor` is built per record.
 */
export function visitValidatedSnapshotLineage(
  lineage: ValidatedSnapshotLineage,
  visit: (index: number, lineId: number, canonHash: number, anchor: string) => void,
): void {
  const record = boundLineageOf(lineage);
  if (record === null) return;
  const { bytes, lineCount } = record;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < lineCount; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    visit(
      index,
      view.getUint32(offset, true),
      view.getUint32(offset + 4, true),
      String.fromCharCode(
        bytes[offset + ANCHOR_OFFSET]! & ANCHOR_MASK,
        bytes[offset + ANCHOR_OFFSET + 1]!,
        bytes[offset + ANCHOR_OFFSET + 2]!,
        bytes[offset + ANCHOR_OFFSET + 3]!,
      ),
    );
  }
}

export function decodeSnapshotLineageIds(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): DecodedSnapshotLineageId[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = recordCountOf(bytes);
  const ids: DecodedSnapshotLineageId[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    ids[index] = {
      lineNumber: index + 1,
      lineId: view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE, true),
    };
  }
  return ids;
}

/**
 * Content-addressed chunked lineage (#456): packed records cut into fixed 1024-line
 * (16 KiB) chunks in `lineage_chunks`, keyed by a dual-seed XXH32 chunk hash (8-byte
 * LE; see `xxh32Bytes`); a `chunked` snapshot row holds only the manifest (~8 B/chunk)
 * in `lineage`, with `lineage_mode` (the #455 `mirror_mode` idiom) saying which. The
 * chunk hash needs only internal consistency (v18 chunks are unshipped, so no persisted
 * compatibility constraint) plus a good avalanche: identical chunks dedupe, a 1-line
 * edit on 100k lines writes one dirty chunk + manifest. A hash collision is detectable,
 * never silent — the write path byte-compares on a hash hit while reads recompute the
 * hash, so corruption fails closed to the content-hash heal instead of serving garbage.
 */
export const SNAPSHOT_LINEAGE_CHUNK_LINES = 1024;
export const SNAPSHOT_LINEAGE_CHUNK_BYTES =
  SNAPSHOT_LINEAGE_CHUNK_LINES * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
const SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES = 8;
export const SNAPSHOT_LINEAGE_CHUNKED_MODE = "chunked";

const XXH32_P1 = 2654435761;
const XXH32_P2 = 2246822519;
const XXH32_P3 = 3266489917;
const XXH32_P4 = 668265263;
const XXH32_P5 = 374761393;

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r)) | 0;
}

/**
 * Pure-JS XXH32 over raw bytes (`Math.imul`, little-endian 4-byte lanes), mirroring
 * `xxh32Ascii` (`src/hashline/hasher.ts`) — but defined directly on bytes: chunk-hash
 * keys need only internal consistency (migration, write and read recompute all share
 * `lineageChunkHash`), not bit-exactness with xxhash-wasm over strings.
 */
export function xxh32Bytes(input: Uint8Array, seed = 0): number {
  const len = input.byteLength;
  const view = new DataView(input.buffer, input.byteOffset, len);
  const s = seed >>> 0;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (s + XXH32_P1 + XXH32_P2) | 0;
    let v2 = (s + XXH32_P2) | 0;
    let v3 = s | 0;
    let v4 = (s - XXH32_P1) | 0;
    const limit = len - 16;
    do {
      v1 = Math.imul(rotl32((v1 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
      v2 = Math.imul(rotl32((v2 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
      v3 = Math.imul(rotl32((v3 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
      v4 = Math.imul(rotl32((v4 + Math.imul(view.getUint32(p, true), XXH32_P2)) | 0, 13), XXH32_P1);
      p += 4;
    } while (p <= limit);
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) | 0;
  } else {
    h = (s + XXH32_P5) | 0;
  }
  h = (h + len) | 0;
  while (p + 4 <= len) {
    h = Math.imul(rotl32((h + Math.imul(view.getUint32(p, true), XXH32_P3)) | 0, 17), XXH32_P4);
    p += 4;
  }
  while (p < len) {
    h = Math.imul(rotl32((h + Math.imul(input[p]!, XXH32_P5)) | 0, 11), XXH32_P1);
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, XXH32_P2);
  h ^= h >>> 13;
  h = Math.imul(h, XXH32_P3);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * The 8-byte little-endian chunk key for one chunk's exact bytes: two independent
 * XXH32 seeds concatenated (seed 0, then 0x9e3779b1 = XXH32_P1), keeping the
 * pre-existing 8-byte key/manifest layout. The single shared helper — migration,
 * persist diff, assembly validation and window-fetch validation all route here.
 */
export function lineageChunkHash(data: Uint8Array): Uint8Array {
  const hash = new Uint8Array(SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  const view = new DataView(hash.buffer);
  view.setUint32(0, xxh32Bytes(data, 0), true);
  view.setUint32(4, xxh32Bytes(data, 0x9e3779b1), true);
  return hash;
}

function chunkHashHex(hash: Uint8Array): string {
  let hex = "";
  for (const byte of hash) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function lineageBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** Native memcmp equality for chunk-sized buffers (the per-byte JS loop is for 8-byte hashes). */
function lineageChunkBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  if (left.byteLength === 0) return true;
  return Buffer.compare(left, right) === 0;
}

/**
 * Process-local cache of chunks that passed full validation (length + chunk hash + anchors) on
 * assembly, keyed by chunk hash (#456 bench follow-up). A hit never skips the DB fetch: the
 * fetched bytes are memcmp'd against the cached validated copy, so a flipped or replaced
 * chunk row still fails closed, while the chunk-hash recompute and anchor scan are paid
 * only on first validation. Bounded with oldest-first eviction; eviction only costs a
 * revalidation, never correctness.
 */
const VALIDATED_LINEAGE_CHUNK_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface ValidatedLineageChunkEntry {
  data: Uint8Array;
  /** Chunk-table generation (`snapshot_chunk_bytes.generation`) at which `data` was validated, or `null` when unknown/untrustworthy for skip-fetch. Any chunk INSERT/UPDATE/DELETE bumps the generation, so equality with the current generation proves the stored row is untouched since validation. */
  generation: number | null;
}

interface ValidatedLineageChunkCache {
  byHash: Map<string, ValidatedLineageChunkEntry>;
  totalBytes: number;
  /** Highest chunk generation observed via `chunkGeneration()`; a later lower read proves a rollback (or counter rewrite) moved the generation backwards, so every stamp — and the assembled cache — is dropped before reuse (#456 round-3 ABA guard). */
  highestGenerationSeen: number | null;
}
const validatedLineageChunkCaches = new WeakMap<DatabaseSync, ValidatedLineageChunkCache>();

function validatedLineageChunkCacheOf(db: DatabaseSync): ValidatedLineageChunkCache {
  let cache = validatedLineageChunkCaches.get(db);
  if (cache === undefined) {
    cache = { byHash: new Map(), totalBytes: 0, highestGenerationSeen: null };
    validatedLineageChunkCaches.set(db, cache);
  }
  return cache;
}

/** Drop every generation stamp (bytes stay usable for memcmp validation) and the assembled-lineage cache: after a rollback the generation can return to a previously stamped value (ABA) while chunk rows are restored to their pre-transaction bytes, so no stamp from before the rollback may be trusted (#456 round-3). */
function clearValidatedLineageChunkStamps(db: DatabaseSync): void {
  const cache = validatedLineageChunkCacheOf(db);
  for (const entry of cache.byHash.values()) entry.generation = null;
  const assembled = assembledLineageCaches.get(db);
  if (assembled !== undefined) {
    assembled.byKey.clear();
    assembled.totalBytes = 0;
  }
}

/**
 * Clear the whole validated-chunk cache (bytes and stamps) plus the assembled-lineage cache.
 * Called on rollback paths: stamps taken inside a rolled-back transaction must never survive it,
 * because rollback also decrements the chunk generation back to (or through) the stamped value.
 */
export function clearValidatedLineageChunkCache(db: DatabaseSync): void {
  const cache = validatedLineageChunkCacheOf(db);
  cache.byHash.clear();
  cache.totalBytes = 0;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — reset the high-water too: a stale rolled-back generation must not make every later chunkGeneration() re-clear freshly stamped entries (#456 round-4 ABA fix).
  cache.highestGenerationSeen = null;
  clearValidatedLineageChunkStamps(db);
}

/**
 * TEST-ONLY seam (#456): seed the validated-chunk cache directly so tests can stage the post-race cache state (different bytes under a current-generation stamp) that a real dual-XXH32 collision would produce.
 *
 * PERIL: this forges validated-cache trust — arbitrary bytes under an arbitrary stamp. NEVER call from production code; the validated cache (and `rememberValidatedLineageChunk`) is module-private, so a test-support module cannot reach it without this export, which is why it stays here under a TEST_ONLY name instead of moving to `test/support/`.
 */
export function seedValidatedLineageChunk_TEST_ONLY(
  db: DatabaseSync,
  hashHex: string,
  data: Uint8Array,
  generation: number | null,
): void {
  rememberValidatedLineageChunk(db, hashHex, data, generation);
}

/** Observe a chunk-generation read: a decrease versus the highest seen drops all stamps/assembled entries before any reuse (#456 round-3 ABA guard). */
function observeChunkGeneration(db: DatabaseSync, generation: number | null): void {
  if (generation === null) return;
  const cache = validatedLineageChunkCacheOf(db);
  if (cache.highestGenerationSeen !== null && generation < cache.highestGenerationSeen) {
    clearValidatedLineageChunkStamps(db);
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — lower the high-water to the observed generation: leaving the stale pre-rollback high-water in place would re-clear stamps/assembled entries on EVERY subsequent chunkGeneration() read until the generation climbed back past it, permanently disabling skip-fetch + the assembled cache (#456 round-4 ABA fix).
    cache.highestGenerationSeen = generation;
  }
  if (cache.highestGenerationSeen === null || generation > cache.highestGenerationSeen) {
    cache.highestGenerationSeen = generation;
  }
}

function rememberValidatedLineageChunk(
  db: DatabaseSync,
  hashHex: string,
  data: Uint8Array,
  generation: number | null = null,
): void {
  const cache = validatedLineageChunkCacheOf(db);
  const existing = cache.byHash.get(hashHex);
  if (existing !== undefined && lineageChunkBytesEqual(existing.data, data)) {
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — no-op re-remember: byte-equal bytes are already cached, so skip the copy. The supplied stamp replaces the old one unconditionally: `null` (unknown generation, or a row this transaction inserted/healed whose rows a rollback would un-insert) clears trust for skip-fetch. Round-3: previously a null stamp silently kept the old stamp.
    existing.generation = generation;
    return;
  }
  if (existing !== undefined) {
    cache.totalBytes -= existing.data.byteLength;
    cache.byHash.delete(hashHex);
  }
  const copy = data.slice();
  cache.byHash.set(hashHex, { data: copy, generation });
  cache.totalBytes += copy.byteLength;
  while (cache.totalBytes > VALIDATED_LINEAGE_CHUNK_CACHE_MAX_BYTES && cache.byHash.size > 1) {
    const oldestHex = cache.byHash.keys().next().value as string;
    cache.totalBytes -= cache.byHash.get(oldestHex)!.data.byteLength;
    cache.byHash.delete(oldestHex);
  }
}

/** Generation stamp of a validated-chunk cache entry, or `null` on miss/unstamped. */
function validatedLineageChunkGeneration(db: DatabaseSync, hashHex: string): number | null {
  return validatedLineageChunkCacheOf(db).byHash.get(hashHex)?.generation ?? null;
}

/** Cached validated bytes for a hash, or `null` on miss. Skip-fetch byte-compares these against the new chunk (#456 round-3 P1). */
function validatedLineageChunkData(db: DatabaseSync, hashHex: string): Uint8Array | null {
  return validatedLineageChunkCacheOf(db).byHash.get(hashHex)?.data ?? null;
}

/** Re-stamp entries validated during a persist with the generation observed at its end (own inserts bump the counter; stamping at the end keeps this persist's entries generation-current after COMMIT, while any later external mutation misses). */
function stampValidatedLineageChunks(
  db: DatabaseSync,
  hashHexes: Iterable<string>,
  generation: number | null,
): void {
  if (generation === null) return;
  const cache = validatedLineageChunkCacheOf(db);
  for (const hashHex of hashHexes) {
    const entry = cache.byHash.get(hashHex);
    if (entry !== undefined) entry.generation = generation;
  }
}

function forgetValidatedLineageChunk(db: DatabaseSync, hashHex: string): void {
  const cache = validatedLineageChunkCacheOf(db);
  const existing = cache.byHash.get(hashHex);
  if (existing !== undefined) {
    cache.totalBytes -= existing.data.byteLength;
    cache.byHash.delete(hashHex);
  }
}

/**
 * Process-local cache of fully assembled + validated lineage bytes, keyed by
 * (chunk-generation, manifest hashes, line count) (#456 bench follow-up). Snapshots are
 * immutable once committed and chunks are content-addressed, so a hit serves a copy of
 * bytes validated at assembly time; the trigger-maintained generation in the key means
 * any INSERT/UPDATE/DELETE on a chunk row (tamper/corruption/deletion — the store itself never
 * updates chunks) misses and revalidates fail-closed. Bounded oldest-first like the chunk cache.
 */
const ASSEMBLED_LINEAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface AssembledLineageCache {
  byKey: Map<string, Uint8Array>;
  totalBytes: number;
}

const assembledLineageCaches = new WeakMap<DatabaseSync, AssembledLineageCache>();

function assembledLineageCacheOf(db: DatabaseSync): AssembledLineageCache {
  let cache = assembledLineageCaches.get(db);
  if (cache === undefined) {
    cache = { byKey: new Map(), totalBytes: 0 };
    assembledLineageCaches.set(db, cache);
  }
  return cache;
}

function assembledLineageCacheKey(
  db: DatabaseSync,
  hashes: readonly Uint8Array[],
  lineCount: number,
): string | null {
  const generation = lineageChunkStmts(db).chunkGeneration();
  if (generation === null) return null;
  let manifestHex = "";
  for (const hash of hashes) manifestHex += chunkHashHex(hash);
  return `${generation}:${lineCount}:${manifestHex}`;
}

function rememberAssembledLineage(db: DatabaseSync, cacheKey: string, bytes: Uint8Array): void {
  const cache = assembledLineageCacheOf(db);
  const existing = cache.byKey.get(cacheKey);
  if (existing !== undefined && lineageChunkBytesEqual(existing, bytes)) return;
  if (existing !== undefined) {
    cache.totalBytes -= existing.byteLength;
    cache.byKey.delete(cacheKey);
  }
  const copy = bytes.slice();
  cache.byKey.set(cacheKey, copy);
  cache.totalBytes += copy.byteLength;
  while (cache.totalBytes > ASSEMBLED_LINEAGE_CACHE_MAX_BYTES && cache.byKey.size > 1) {
    const oldestKey = cache.byKey.keys().next().value as string;
    cache.totalBytes -= cache.byKey.get(oldestKey)!.byteLength;
    cache.byKey.delete(oldestKey);
  }
}
/** Chunk count covering `lineCount` lines: zero lines cover zero chunks (empty manifest). */
function snapshotLineageChunkCount(lineCount: number): number {
  return lineCount <= 0 ? 0 : Math.ceil(lineCount / SNAPSHOT_LINEAGE_CHUNK_LINES);
}

function chunkLinesAt(lineCount: number, chunkIndex: number): number {
  return Math.min(
    SNAPSHOT_LINEAGE_CHUNK_LINES,
    lineCount - chunkIndex * SNAPSHOT_LINEAGE_CHUNK_LINES,
  );
}

/**
 * The manifest's chunk hashes in order, or `null` unless the manifest covers `lineCount`
 * exactly (`ceil(lineCount/1024)` 8-byte hashes — a truncated or padded manifest fails
 * closed here before any chunk is fetched).
 */
export function parseChunkManifest(
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array[] | null {
  if (manifest === null || manifest === undefined) return null;
  if (!Number.isSafeInteger(lineCount) || lineCount < 0) return null;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — bound BEFORE any per-chunk slice allocation: a crafted row claiming ~33.5M lines would otherwise demand ~268 MB of chunk-hash slices; SERVED_MAX_LINES (~196 chunks) is the served admission budget, anything above fails closed to content-hash heal.
  if (lineCount > SERVED_MAX_LINES) return null;
  const bytes = asBytes(manifest);
  if (
    bytes.byteLength !==
    snapshotLineageChunkCount(lineCount) * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES
  ) {
    return null;
  }
  const hashes: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES) {
    hashes.push(bytes.slice(offset, offset + SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES));
  }
  return hashes;
}

/** Hex keys of every chunk a manifest references, or `null` when the manifest is invalid. */
export function chunkHashKeysOfManifest(
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Set<string> | null {
  const hashes = parseChunkManifest(manifest, lineCount);
  if (hashes === null) return null;
  return new Set(hashes.map(chunkHashHex));
}

interface LineageChunkStmts {
  getChunk: (hash: Uint8Array) => { data: Uint8Array } | undefined;
  /** Batch-fetch chunks by hash in one IN query, keyed by chunk-hash hex. */
  getChunks: (hashes: readonly Uint8Array[]) => Map<string, Uint8Array>;
  /** Batch-fetch existence of chunk hashes in IN queries (PK-only SELECT, no blob loads), keyed by chunk-hash hex (#456 round-3: the expected length is implied by predecessor-manifest span + skip-fetch cache byte-compare, so `length(data)` need not be read). */
  getChunkHashes: (hashes: readonly Uint8Array[]) => Set<string>;
  /** Trigger-maintained chunk generation (#456 bench follow-up), or `null` when unavailable. */
  chunkGeneration: () => number | null;
  insertChunk: (hash: Uint8Array, data: Uint8Array) => void;
  replaceChunk: (hash: Uint8Array, data: Uint8Array) => void;
}

const lineageChunkStmtsCache = new WeakMap<DatabaseSync, LineageChunkStmts>();
function lineageChunkStmts(db: DatabaseSync): LineageChunkStmts {
  let cached = lineageChunkStmtsCache.get(db);
  if (cached === undefined) {
    const getStmt = db.prepare(`SELECT data FROM lineage_chunks WHERE chunk_hash = ?`);
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO lineage_chunks (chunk_hash, data) VALUES (?, ?)`,
    );
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — heal replacement is explicit DELETE + INSERT, never INSERT OR REPLACE: REPLACE's implicit delete does not fire DELETE triggers (recursive_triggers OFF), so the trigger-maintained byte counter would keep the old length plus the new one. DELETE subtracts and bumps generation; the INSERT re-adds.
    const deleteStmt = db.prepare(`DELETE FROM lineage_chunks WHERE chunk_hash = ?`);
    const getManyStmts = new Map<number, ReturnType<DatabaseSync["prepare"]>>();
    const getHashStmts = new Map<number, ReturnType<DatabaseSync["prepare"]>>();
    const getHashStmtFor = (count: number): ReturnType<DatabaseSync["prepare"]> => {
      let stmt = getHashStmts.get(count);
      if (stmt === undefined) {
        const placeholders = Array.from({ length: count }, () => "?").join(", ");
        // pi-lens-ignore: sql-injection -- placeholders are generated '?' tokens only; every hash value is bound as a parameter
        stmt = db.prepare(
          `SELECT chunk_hash FROM lineage_chunks WHERE chunk_hash IN (${placeholders})`,
        );
        getHashStmts.set(count, stmt);
      }
      return stmt;
    };
    let generationStmt: ReturnType<DatabaseSync["prepare"]> | undefined;
    const getManyStmtFor = (count: number): ReturnType<DatabaseSync["prepare"]> => {
      let stmt = getManyStmts.get(count);
      if (stmt === undefined) {
        const placeholders = Array.from({ length: count }, () => "?").join(", ");
        // pi-lens-ignore: sql-injection -- placeholders are generated '?' tokens only; every hash value is bound as a parameter
        stmt = db.prepare(
          `SELECT chunk_hash, data FROM lineage_chunks WHERE chunk_hash IN (${placeholders})`,
        );
        getManyStmts.set(count, stmt);
      }
      return stmt;
    };
    cached = {
      // SAFETY: the SELECT names exactly `data`; node:sqlite rows are untyped.
      getChunk: (hash) => getStmt.get(hash) as { data: Uint8Array } | undefined,
      getChunks: (hashes) => {
        const unique = new Map<string, Uint8Array>();
        for (const hash of hashes) unique.set(chunkHashHex(hash), hash);
        const byHex = new Map<string, Uint8Array>();
        if (unique.size === 0) return byHex;
        // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — batch IN queries at 256 hashes: one placeholder per hash in a single IN exceeds SQLite's bound-variable limit (>32766 hashes) and would throw out of the fail-closed resolve paths.
        const uniqueValues = [...unique.values()];
        for (let batchStart = 0; batchStart < uniqueValues.length; batchStart += 256) {
          const batch = uniqueValues.slice(batchStart, batchStart + 256);
          // SAFETY: the SELECT names exactly `chunk_hash, data`; node:sqlite rows are untyped.
          const rows = getManyStmtFor(batch.length).all(...batch) as {
            chunk_hash: Uint8Array;
            data: Uint8Array;
          }[];
          for (const row of rows)
            byHex.set(chunkHashHex(asBytes(row.chunk_hash)), asBytes(row.data));
        }
        return byHex;
      },
      getChunkHashes: (hashes) => {
        const unique = new Map<string, Uint8Array>();
        for (const hash of hashes) unique.set(chunkHashHex(hash), hash);
        const hexes = new Set<string>();
        if (unique.size === 0) return hexes;
        const uniqueValues = [...unique.values()];
        for (let batchStart = 0; batchStart < uniqueValues.length; batchStart += 256) {
          const batch = uniqueValues.slice(batchStart, batchStart + 256);
          // SAFETY: the SELECT names exactly `chunk_hash`; node:sqlite rows are untyped.
          const rows = getHashStmtFor(batch.length).all(...batch) as {
            chunk_hash: Uint8Array;
          }[];
          for (const row of rows) hexes.add(chunkHashHex(asBytes(row.chunk_hash)));
        }
        return hexes;
      },
      chunkGeneration: () => {
        try {
          generationStmt ??= db.prepare(`SELECT generation FROM snapshot_chunk_bytes WHERE id = 1`);
          const row = generationStmt.get() as { generation?: unknown } | undefined;
          const generation = row?.generation;
          const value =
            typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0
              ? generation
              : null;
          // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — every generation read observes the ABA guard, so a rollback-decremented generation drops stamps before reuse (#456 round-3).
          observeChunkGeneration(db, value);
          return value;
        } catch {
          generationStmt = undefined;
          return null;
        }
      },
      insertChunk: (hash, data) => {
        insertStmt.run(hash, data);
      },
      replaceChunk: (hash, data) => {
        deleteStmt.run(hash);
        insertStmt.run(hash, data);
      },
    };
    lineageChunkStmtsCache.set(db, cached);
  }
  return cached;
}

/**
 * One fetched chunk, fail closed: exact byte length for its line span, chunk-hash recomputation
 * equal to the manifest hash, and every record's anchor spelling valid — else `null`, so a
 * corrupt/missing/wrong-hash chunk reads as invalid lineage and the caller heals by
 * content-hash re-materialization, never serving garbage.
 */
function validatedLineageChunk(
  db: DatabaseSync,
  data: Uint8Array,
  expectedHash: Uint8Array,
  linesInChunk: number,
  generationAtFetch: number | null,
): Uint8Array | null {
  if (data.byteLength !== linesInChunk * SNAPSHOT_LINEAGE_BYTES_PER_LINE) return null;
  const hashHex = chunkHashHex(expectedHash);
  const cached = validatedLineageChunkCacheOf(db).byHash.get(hashHex);
  if (cached !== undefined && lineageChunkBytesEqual(cached.data, data)) {
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — fetched bytes memcmp-equal the validated copy, so the row held those bytes at fetch time; refresh the stamp to the pre-fetch generation (#456 round-3 fix A: stamped after fetch, a concurrent tamper between fetch and stamp read would stamp corrupt bytes with the post-tamper generation).
    cached.generation = generationAtFetch;
    return data;
  }
  if (!lineageBytesEqual(lineageChunkHash(data), expectedHash)) return null;
  if (validateSnapshotLineageBlob(data, linesInChunk) === null) return null;
  rememberValidatedLineageChunk(db, hashHex, data, generationAtFetch);
  return data;
}

/**
 * Batch-fetch and validate the chunks `hashes` (in manifest order, starting at chunk
 * `firstChunkIndex`) with one IN query. `null` on any missing or invalid chunk.
 */
function fetchValidatedLineageChunks(
  db: DatabaseSync,
  hashes: readonly Uint8Array[],
  lineCount: number,
  firstChunkIndex: number,
): Uint8Array[] | null {
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — SQL failures (missing table, var-limit, IO) fail closed to null here so resolve/assemble callers heal by content hash instead of throwing out of a read.
  let byHex: Map<string, Uint8Array>;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — capture the generation BEFORE the fetch (#456 round-3 fix A): it is a safe lower bound — a writer committing during the fetch moves the generation past the stamp, so skip-fetch later misses and fails closed, never trusting pre-tamper bytes stamped post-tamper.
  const generationAtFetch = lineageChunkStmts(db).chunkGeneration();
  try {
    byHex = lineageChunkStmts(db).getChunks(hashes);
  } catch {
    return null;
  }
  const chunks: Uint8Array[] = [];
  for (let index = 0; index < hashes.length; index++) {
    const data = byHex.get(chunkHashHex(hashes[index]!));
    if (data === undefined) return null;
    const chunk = validatedLineageChunk(
      db,
      data,
      hashes[index]!,
      chunkLinesAt(lineCount, firstChunkIndex + index),
      generationAtFetch,
    );
    if (chunk === null) return null;
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * Assemble a chunked snapshot's full packed lineage bytes from its manifest, fetching each
 * chunk by hash and validating it (length + hash + anchors). `null` on any missing,
 * truncated, mis-hashed, or malformed chunk. Concatenation streams chunk buffers into one
 * preallocated output — no per-line objects beyond the caller's own decode.
 */
export function assembleChunkedLineageBytes(
  db: DatabaseSync,
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  const hashes = parseChunkManifest(manifest, lineCount);
  if (hashes === null) return null;
  const cacheKey = assembledLineageCacheKey(db, hashes, lineCount);
  if (cacheKey !== null) {
    const cached = assembledLineageCacheOf(db).byKey.get(cacheKey);
    if (cached !== undefined) return cached.slice();
  }
  const chunks = fetchValidatedLineageChunks(db, hashes, lineCount, 0);
  if (chunks === null) return null;
  const out = new Uint8Array(lineCount * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  for (let index = 0; index < chunks.length; index++) {
    out.set(chunks[index]!, index * SNAPSHOT_LINEAGE_CHUNK_BYTES);
  }
  if (cacheKey !== null) rememberAssembledLineage(db, cacheKey, out);
  return out;
}

/**
 * The packed bytes of only the half-open line range `[startIndex, endIndexExclusive)` of a
 * chunked snapshot: fetches and validates only the overlapping 1024-line chunks (one or
 * two rows for a line window), never the whole lineage. Range bounds clamp to the
 * snapshot; `null` when the manifest or any overlapping chunk is invalid.
 */
export function assembleChunkedLineageRangeBytes(
  db: DatabaseSync,
  manifest: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  startIndex: number,
  endIndexExclusive: number,
): Uint8Array | null {
  const hashes = parseChunkManifest(manifest, lineCount);
  if (hashes === null) return null;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndexExclusive)) return null;
  const start = Math.max(0, startIndex);
  const end = Math.min(lineCount, endIndexExclusive);
  if (start > end) return null;
  if (start === end) return new Uint8Array(0);
  const firstChunk = Math.floor(start / SNAPSHOT_LINEAGE_CHUNK_LINES);
  const lastChunk = Math.floor((end - 1) / SNAPSHOT_LINEAGE_CHUNK_LINES);
  const chunks = fetchValidatedLineageChunks(
    db,
    hashes.slice(firstChunk, lastChunk + 1),
    lineCount,
    firstChunk,
  );
  if (chunks === null) return null;
  const out = new Uint8Array((end - start) * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  for (let chunkOffset = 0; chunkOffset < chunks.length; chunkOffset++) {
    const index = firstChunk + chunkOffset;
    const chunk = chunks[chunkOffset]!;
    const chunkStartLine = index * SNAPSHOT_LINEAGE_CHUNK_LINES;
    const copyStart = Math.max(start, chunkStartLine);
    const copyEnd = Math.min(end, chunkStartLine + chunkLinesAt(lineCount, index));
    out.set(
      chunk.subarray(
        (copyStart - chunkStartLine) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
        (copyEnd - chunkStartLine) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
      ),
      (copyStart - start) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return out;
}

/**
 * The validated packed lineage bytes of one snapshot row, mode-sniffed (#456): `chunked`
 * rows assemble from `lineage_chunks`; every other row is a legacy packed BLOB validated
 * as before. `null` fails closed — callers heal by content hash, never serve the bytes.
 */
export function resolveSnapshotLineageBytes(
  db: DatabaseSync,
  lineageMode: string | null | undefined,
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): Uint8Array | null {
  if (lineageMode === SNAPSHOT_LINEAGE_CHUNKED_MODE) {
    return assembleChunkedLineageBytes(db, blob, lineCount);
  }
  return validateSnapshotLineageBlob(blob, lineCount);
}

/**
 * The validated packed bytes of one row's half-open line range: chunked rows fetch only
 * the overlapping chunks; legacy packed rows slice their (already selected) BLOB.
 */
export function resolveSnapshotLineageRangeBytes(
  db: DatabaseSync,
  lineageMode: string | null | undefined,
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
  startIndex: number,
  endIndexExclusive: number,
): Uint8Array | null {
  if (lineageMode === SNAPSHOT_LINEAGE_CHUNKED_MODE) {
    return assembleChunkedLineageRangeBytes(db, blob, lineCount, startIndex, endIndexExclusive);
  }
  const validated = validateSnapshotLineageBlob(blob, lineCount);
  if (validated === null) return null;
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndexExclusive)) return null;
  const start = Math.max(0, startIndex);
  const end = Math.min(lineCount, endIndexExclusive);
  if (start > end) return null;
  return validated.slice(
    start * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    end * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
  );
}

/** Cut packed lineage bytes into 1024-line chunks with their content hashes and manifest. */
export function chunkPackedLineageBytes(packed: Uint8Array): {
  manifest: Uint8Array;
  chunks: readonly { hash: Uint8Array; data: Uint8Array }[];
} {
  if (packed.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) {
    throw new Error(
      `packed lineage length ${packed.byteLength} is not a multiple of ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}`,
    );
  }
  const chunks: { hash: Uint8Array; data: Uint8Array }[] = [];
  const manifest = new Uint8Array(
    snapshotLineageChunkCount(packed.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE) *
      SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES,
  );
  for (
    let offset = 0, index = 0;
    offset < packed.byteLength;
    offset += SNAPSHOT_LINEAGE_CHUNK_BYTES, index++
  ) {
    const data = packed.slice(offset, offset + SNAPSHOT_LINEAGE_CHUNK_BYTES);
    const hash = lineageChunkHash(data);
    chunks.push({ hash, data });
    manifest.set(hash, index * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  }
  return { manifest, chunks };
}

/**
 * A predecessor snapshot for chunk-diffed persistence: its manifest, line count, and its
 * VALIDATED packed bytes (e.g. from `resolveSnapshotLineageBytes`). A new chunk byte-equal
 * to the predecessor chunk at the same index reuses the predecessor manifest hash without
 * hashing or fetching — sound because the predecessor bytes were validated against that
 * manifest, so equal bytes have that hash.
 */
export interface PersistLineagePredecessor {
  manifest: Uint8Array | ArrayBuffer | null | undefined;
  lineCount: number;
}

/**
/**
 * Persist one packed lineage as content-addressed chunks and return its manifest.
 *
 * Transaction ownership (#456 round-3 fix B): when the caller is not already in a transaction,
 * this owns `BEGIN IMMEDIATE` … `COMMIT` (and clears the validated-chunk cache on rollback), so the
 * generation read, existence probe and writes are one atomic unit with no TOCTOU window. Callers
 * inside their own transaction (materialization) join it and own its rollback.
 */
export function persistLineageChunks(
  db: DatabaseSync,
  packed: Uint8Array,
  predecessor?: PersistLineagePredecessor,
  options?: { anchorsValidated?: boolean },
): Uint8Array {
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const manifest = persistLineageChunksInTxn(db, packed, predecessor, options);
    if (ownedTransaction) db.exec("COMMIT");
    return manifest;
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        reportDiagnostic(
          "snapshot-lineage",
          "[snapshot-lineage] failed to rollback lineage chunk persist:",
          rollbackError,
        );
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — stamps taken inside the rolled-back transaction must not survive it: rollback decrements the generation, and a later ABA return to the stamped value would trust restored rows (#456 round-3 fix B).
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}

/**
 * Predecessor reuse: stored row NOT fetched only when a PK probe proves existence, the cache stamp
 * equals the start generation, AND cached bytes byte-equal the new chunk (#456 round-3 P1).
 * Stamp discipline (fix B): verified-present/skipped rows re-stamp at end-of-persist; rows this
 * transaction inserted/healed keep a `null` stamp (a rollback un-inserts them and restores the
 * generation). Every other chunk byte-compares: missing inserts, corrupt (own hash != key) heals
 * via DELETE+INSERT, self-consistent-but-different is a true collision and throws.
 */
function persistLineageChunksInTxn(
  db: DatabaseSync,
  packed: Uint8Array,
  predecessor?: PersistLineagePredecessor,
  options?: { anchorsValidated?: boolean },
): Uint8Array {
  if (packed.byteLength % SNAPSHOT_LINEAGE_BYTES_PER_LINE !== 0) {
    throw new Error(
      `packed lineage length ${packed.byteLength} is not a multiple of ${SNAPSHOT_LINEAGE_BYTES_PER_LINE}`,
    );
  }
  const lineCount = packed.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — persist/upsert-side bound (parseChunkManifest's bound guards reads only): a packed input above the served admission budget fails closed here instead of minting an unreadable manifest.
  if (lineCount > SERVED_MAX_LINES) {
    throw new Error(
      `packed lineage line count ${lineCount} exceeds SERVED_MAX_LINES ${SERVED_MAX_LINES}`,
    );
  }
  const chunkCount = snapshotLineageChunkCount(lineCount);
  const manifest = new Uint8Array(chunkCount * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  const predecessorHashes =
    predecessor !== undefined
      ? parseChunkManifest(predecessor.manifest, predecessor.lineCount)
      : null;
  const { getChunk, getChunks, getChunkHashes, insertChunk, replaceChunk, chunkGeneration } =
    lineageChunkStmts(db);
  let generationAtStart = chunkGeneration();
  const chunkByteLength = (index: number): number =>
    Math.min(
      packed.byteLength - index * SNAPSHOT_LINEAGE_CHUNK_BYTES,
      SNAPSHOT_LINEAGE_CHUNK_BYTES,
    );
  const chunkBytesAt = (index: number): Uint8Array =>
    packed.subarray(
      index * SNAPSHOT_LINEAGE_CHUNK_BYTES,
      index * SNAPSHOT_LINEAGE_CHUNK_BYTES + chunkByteLength(index),
    );
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — hash every chunk once up front: the hash decides predecessor-position equality, the manifest, and the bulk fetches below. Round-3 trim: when the cache holds validated bytes under the predecessor hash at this index and they byte-equal the new chunk, reuse the predecessor hash WITHOUT hashing (equal bytes => equal hash); cold cache falls back to hashing. The materialize caller has no edited-line-range dirty set to thread (deriving one needs predecessor bytes), so this cache shortcut plus hash-all fallback is the trim.
  const hashes: Uint8Array[] = [];
  const hashHexes: string[] = [];
  for (let index = 0; index < chunkCount; index++) {
    const predecessorHash = predecessorHashes?.[index];
    let hash: Uint8Array | undefined;
    if (predecessorHash !== undefined) {
      const cached = validatedLineageChunkData(db, chunkHashHex(predecessorHash));
      if (
        cached !== null &&
        cached.byteLength === chunkByteLength(index) &&
        lineageChunkBytesEqual(cached, chunkBytesAt(index))
      ) {
        hash = predecessorHash;
      }
    }
    hash ??= lineageChunkHash(chunkBytesAt(index));
    hashes.push(hash);
    hashHexes.push(chunkHashHex(hash));
    manifest.set(hash, index * SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES);
  }
  const isUnchanged = (index: number): boolean =>
    predecessorHashes !== null &&
    predecessor !== undefined &&
    index < predecessorHashes.length &&
    chunkHashHex(predecessorHashes[index]!) === hashHexes[index] &&
    chunkLinesAt(predecessor.lineCount, index) * SNAPSHOT_LINEAGE_BYTES_PER_LINE ===
      chunkByteLength(index);
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — one batched PK-only existence probe for every chunk, reused for the predecessor diff and dirty-chunk storage verification; `null` = probe unavailable (no skip-fetch, no assumed-absent rows). Round-3: a generation re-read right after the probe catches a writer that committed between generationAtStart and the probe — mismatch disables skip-fetch and the assumed-absent shortcut (byte-fetch path).
  let storedHashes: Set<string> | null;
  try {
    storedHashes = getChunkHashes(hashes);
  } catch {
    storedHashes = null;
  }
  if (chunkGeneration() !== generationAtStart) {
    generationAtStart = null;
    storedHashes = null;
  }
  const skipFetch = (index: number): boolean => {
    if (generationAtStart === null || storedHashes?.has(hashHexes[index]!) !== true) return false;
    if (validatedLineageChunkGeneration(db, hashHexes[index]!) !== generationAtStart) return false;
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — #456 round-3 P1: also require the cached validated bytes to byte-equal the new chunk (cached length implied). Equal hash + equal stored length is NOT enough: a colliding different-by-bytes chunk would silently alias. Mismatch falls through to ensureStored (genuine collision throws, corrupt heals).
    const cached = validatedLineageChunkData(db, hashHexes[index]!);
    return (
      cached !== null &&
      cached.byteLength === chunkByteLength(index) &&
      lineageChunkBytesEqual(cached, chunkBytesAt(index))
    );
  };
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — cache-miss unchanged chunks take one batched byte fetch (compared + healed below), never per-chunk SELECTs.
  const cacheMissHashes: Uint8Array[] = [];
  for (let index = 0; index < chunkCount; index++) {
    if (isUnchanged(index) && !skipFetch(index)) cacheMissHashes.push(hashes[index]!);
  }
  let bulkStored: Map<string, Uint8Array> | null = null;
  if (cacheMissHashes.length > 0) {
    try {
      bulkStored = getChunks(cacheMissHashes);
    } catch {
      bulkStored = null;
    }
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — generation re-check after the bulk fetch (#456 round-3 fix B): a writer that committed mid-fetch makes the bulk bytes stale; drop them and let ensureStored fetch per-chunk inside the transaction instead.
    if (chunkGeneration() !== generationAtStart) {
      generationAtStart = null;
      storedHashes = null;
      bulkStored = null;
    }
  }
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — corrupt-vs-collision rule: stored bytes whose OWN recomputed hash differs from the key row are corrupt (replace so heal completes); stored bytes self-consistent yet different from the new bytes are a true collision and fail the transaction closed. `stored === undefined` means "not fetched" (fetch now); `null` means known-absent from a successful bulk fetch. Returns how the row was satisfied, for cache-stamp discipline.
  const ensureStored = (
    index: number,
    stored: Uint8Array | null | undefined,
  ): "present" | "inserted" | "healed" => {
    const hash = hashes[index]!;
    const data = chunkBytesAt(index);
    let storedBytes: Uint8Array | null;
    if (stored === undefined) {
      const row = getChunk(hash);
      storedBytes = row === undefined ? null : asBytes(row.data);
    } else {
      storedBytes = stored;
    }
    if (storedBytes === null) {
      insertChunk(hash, data.slice());
      return "inserted";
    }
    if (lineageChunkBytesEqual(storedBytes, data)) return "present";
    if (!lineageBytesEqual(lineageChunkHash(storedBytes), hash)) {
      forgetValidatedLineageChunk(db, hashHexes[index]!);
      replaceChunk(hash, data.slice());
      return "healed";
    }
    throw new Error("lineage chunk hash collision: stored bytes differ for one chunk hash");
  };
  const validatedHexes = new Set<string>();
  const rememberVerified = (index: number, stampAtEnd: boolean): void => {
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — checked-encode callers pass anchorsValidated so the cold path reuses encode-time anchor validation instead of re-scanning every chunk; otherwise each verified chunk is anchor-scanned before it may enter the generation-stamped cache.
    const data = chunkBytesAt(index);
    if (
      options?.anchorsValidated !== true &&
      validateSnapshotLineageBlob(data, data.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE) === null
    ) {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — anchor-invalid bytes are still persisted (read paths validate + heal; fixtures plant corrupt lineages through this seam) but never enter the validated cache.
      return;
    }
    rememberValidatedLineageChunk(db, hashHexes[index]!, data);
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — only rows verified merely-present are re-stamped at the end (#456 round-3 rubber-stamp discipline above); rows inserted/healed by THIS transaction keep a null stamp until a post-commit fetch revalidates them.
    if (stampAtEnd) validatedHexes.add(hashHexes[index]!);
  };
  for (let index = 0; index < chunkCount; index++) {
    if (isUnchanged(index) && skipFetch(index)) {
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — #456 round-3 P3 restamp rule: record skipped-unchanged hashes for end-of-persist re-stamping, so every successful persist re-stamps ALL unchanged hashes it skipped with the same end generation (no alternation between skip and bulk-fetch across consecutive edits).
      validatedHexes.add(hashHexes[index]!);
      continue;
    }
    let outcome: "present" | "inserted" | "healed";
    if (isUnchanged(index) && bulkStored !== null) {
      outcome = ensureStored(index, bulkStored.get(hashHexes[index]!) ?? null);
    } else if (
      !isUnchanged(index) &&
      storedHashes !== null &&
      !storedHashes.has(hashHexes[index]!)
    ) {
      outcome = ensureStored(index, null);
    } else {
      outcome = ensureStored(index, undefined);
    }
    rememberVerified(index, outcome === "present");
  }
  stampValidatedLineageChunks(db, validatedHexes, chunkGeneration());
  return manifest;
}

/**
 * The `lineage_chunks` rows no surviving snapshot manifest references. The caller
 * owns the transaction (vacuum's eviction pass); a chunk any committed OR uncommitted
 * chunked row still names survives, so lease/undo pins keep their chunks alive.
 */
export function findUnreferencedLineageChunkHashes(db: DatabaseSync): Uint8Array[] {
  const referenced = new Set<string>();
  const manifests = db
    .prepare(
      "SELECT lineage, line_count FROM file_snapshots WHERE lineage_mode = ? AND lineage IS NOT NULL",
    )
    .all(SNAPSHOT_LINEAGE_CHUNKED_MODE) as { lineage?: unknown; line_count?: unknown }[];
  for (const row of manifests) {
    const manifest = asBytes(row.lineage as Uint8Array | null);
    const lineCount = typeof row.line_count === "number" ? row.line_count : Number.NaN;
    // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — fail closed: a malformed manifest drops its references from the scan, so reclaiming would delete chunks it may still name; any malformed manifest aborts the whole reclaim pass (empty orphan set).
    if (parseChunkManifest(manifest, lineCount) === null) return [];
    for (
      let offset = 0;
      offset < manifest.byteLength;
      offset += SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES
    ) {
      referenced.add(
        chunkHashHex(manifest.subarray(offset, offset + SNAPSHOT_LINEAGE_CHUNK_HASH_BYTES)),
      );
    }
  }
  const stored = db.prepare(`SELECT chunk_hash FROM lineage_chunks`).all() as {
    chunk_hash?: unknown;
  }[];
  const orphans: Uint8Array[] = [];
  for (const row of stored) {
    const hash = asBytes(row.chunk_hash as Uint8Array | null);
    if (!referenced.has(chunkHashHex(hash))) orphans.push(hash.slice());
  }
  return orphans;
}

export function deleteUnreferencedLineageChunks(db: DatabaseSync): number {
  return reclaimUnreferencedLineageChunks(db).chunks;
}

export function reclaimUnreferencedLineageChunks(db: DatabaseSync): {
  chunks: number;
  bytes: number;
} {
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — scan + deletes run in ONE BEGIN IMMEDIATE when the caller is not already in a transaction: a concurrent commit cannot reference a scanned-orphan chunk between the scan and its DELETE. Callers already in a transaction (vacuum) join theirs.
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const orphans = findUnreferencedLineageChunkHashes(db);
    if (orphans.length === 0) {
      if (ownedTransaction) db.exec("COMMIT");
      return { chunks: 0, bytes: 0 };
    }
    const deleteChunk = db.prepare(`DELETE FROM lineage_chunks WHERE chunk_hash = ?`);
    let bytes = 0;
    for (const hash of orphans) {
      const row = db
        .prepare(`SELECT length(data) AS n FROM lineage_chunks WHERE chunk_hash = ?`)
        .get(hash) as { n?: unknown } | undefined;
      if (typeof row?.n === "number" && Number.isSafeInteger(row.n) && row.n >= 0) bytes += row.n;
      deleteChunk.run(hash);
    }
    if (ownedTransaction) db.exec("COMMIT");
    return { chunks: orphans.length, bytes };
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        reportDiagnostic(
          "snapshot-lineage",
          "[snapshot-lineage] failed to rollback lineage chunk reclaim:",
          rollbackError,
        );
      }
      // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — rollback restores generation; drop cache stamps taken in the rolled-back transaction (#456 round-3 fix B).
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}

function parseLegacyDigest(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffffffff) return null;
  return parsed >>> 0;
}

function parseLegacyLineId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    return null;
  }
  return value >>> 0;
}

function isTransaction(db: DatabaseSync): boolean {
  // SAFETY: node:sqlite exposes `isTransaction` at runtime although DatabaseSync's public type omits it.
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return row?.name === table;
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((row) => row.name === column);
}

interface LegacyLineageRow {
  snapshot_id: number;
  line_number: number;
  line_id: unknown;
  canon_hash: unknown;
  raw_hash: unknown;
  anchor: unknown;
}

interface SnapshotTarget {
  snapshotId: number;
  path: string;
  snapshotHash: string;
  reason: string;
}

interface PendingSnapshot {
  path: string;
  snapshotHash: string;
  lineCount: number;
}

interface PackedRepairRow {
  snapshot_id: number;
  path: string;
  snapshot_hash: string;
  line_count: number;
}

function quarantineSnapshots(db: DatabaseSync, targets: readonly SnapshotTarget[]): void {
  if (targets.length === 0) return;
  const deleteSnapshot = db.prepare("DELETE FROM file_snapshots WHERE snapshot_id = ?");
  const deleteLeases = tableExists(db, "served_leases")
    ? db.prepare("DELETE FROM served_leases WHERE file_path = ? AND served_snapshot_hash = ?")
    : undefined;
  for (const target of targets) {
    reportDiagnostic(
      "snapshot-lineage",
      `[snapshot-lineage] quarantined snapshot ${target.snapshotId} (${target.path}): ${target.reason}`,
    );
    deleteSnapshot.run(target.snapshotId);
    deleteLeases?.run(target.path, target.snapshotHash);
  }
}

function selectPackedRepairRows(db: DatabaseSync): PackedRepairRow[] {
  const rows = db
    .prepare(
      "SELECT snapshot_id, path, snapshot_hash, line_count " +
        "FROM file_snapshots WHERE lineage IS NULL",
    )
    .all();
  // SAFETY: the SELECT names exactly these columns; node:sqlite rows are untyped.
  return rows as unknown as PackedRepairRow[];
}

function applyPackedRepair(db: DatabaseSync, rows: readonly PackedRepairRow[]): void {
  if (rows.length === 0) return;
  const updateEmpty = db.prepare(
    "UPDATE file_snapshots SET lineage = zeroblob(0) WHERE snapshot_id = ?",
  );
  const quarantined: SnapshotTarget[] = [];
  for (const row of rows) {
    if (row.line_count === 0) {
      updateEmpty.run(row.snapshot_id);
      continue;
    }
    quarantined.push({
      snapshotId: row.snapshot_id,
      path: row.path,
      snapshotHash: row.snapshot_hash,
      reason: `NULL lineage for a ${row.line_count}-line snapshot`,
    });
  }
  quarantineSnapshots(db, quarantined);
}

function repairPackedLineageRows(db: DatabaseSync): void {
  const rows = selectPackedRepairRows(db);
  if (rows.length === 0) return;
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    applyPackedRepair(db, rows);
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        reportDiagnostic(
          "snapshot-lineage",
          "[snapshot-lineage] failed to rollback lineage repair:",
          rollbackError,
        );
      }
    }
    throw error;
  }
}

/**
 * Transactional, idempotent migration from the row-oriented `line_lineage` table to one packed
 * `file_snapshots.lineage` blob per committed snapshot. A failure rolls back both the column and
 * the legacy table, leaving the old store usable. Malformed legacy rows quarantine only their own
 * snapshot (and its dependent `served_leases`); healthy snapshots keep migrating.
 */
export function migrateLineageToPackedColumns(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  const legacyExists = tableExists(db, "line_lineage");
  const lineageColumnExists = columnExists(db, "file_snapshots", "lineage");
  if (!legacyExists && lineageColumnExists) {
    repairPackedLineageRows(db);
    return;
  }

  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    if (!lineageColumnExists) {
      // pi-lens-ignore: sql-injection -- fixed identifier; no external input
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage BLOB");
    }
    if (!legacyExists) {
      applyPackedRepair(db, selectPackedRepairRows(db));
      if (ownedTransaction) db.exec("COMMIT");
      return;
    }
    const rawPendingRows = db
      .prepare(
        "SELECT snapshot_id, path, snapshot_hash, line_count FROM file_snapshots WHERE lineage IS NULL",
      )
      .all();
    // SAFETY: the SELECT names exactly these columns; node:sqlite rows are untyped.
    const pendingRows = rawPendingRows as unknown as {
      snapshot_id: number;
      path: string;
      snapshot_hash: string;
      line_count: number;
    }[];
    const pending = new Map<number, PendingSnapshot>(
      pendingRows.map((row) => [
        row.snapshot_id,
        { path: row.path, snapshotHash: row.snapshot_hash, lineCount: row.line_count },
      ]),
    );
    const quarantined: SnapshotTarget[] = [];
    if (pending.size > 0) {
      const update = db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?");
      const updateEmpty = db.prepare(
        "UPDATE file_snapshots SET lineage = zeroblob(0) WHERE snapshot_id = ?",
      );
      const legacyColumnExists = columnExists(db, "line_lineage", "raw_hash");
      const selectRows = legacyColumnExists
        ? db.prepare(
            "SELECT snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor " +
              "FROM line_lineage ORDER BY snapshot_id ASC, line_number ASC",
          )
        : db.prepare(
            "SELECT snapshot_id, line_number, line_id, canon_hash, NULL AS raw_hash, anchor " +
              "FROM line_lineage ORDER BY snapshot_id ASC, line_number ASC",
          );
      let currentSnapshotId: number | undefined;
      let lines: SnapshotLineageLine[] = [];
      let corruptReason: string | undefined;
      let expectedLineNumber = 1;

      const finalize = (snapshotId: number): void => {
        const meta = pending.get(snapshotId);
        pending.delete(snapshotId);
        if (meta === undefined) return;
        let reason = corruptReason;
        if (reason === undefined && lines.length !== meta.lineCount) {
          reason = `legacy lineage count ${lines.length} does not match line_count ${meta.lineCount}`;
        }
        if (reason !== undefined) {
          quarantined.push({
            snapshotId,
            path: meta.path,
            snapshotHash: meta.snapshotHash,
            reason,
          });
        } else {
          update.run(
            encodeSnapshotLineageColumns(
              lines.map((line) => line.anchor),
              lines.map((line) => line.lineId),
              lines.map((line) => line.canonHash),
              lines.map((line) => line.rawHash),
            ),
            snapshotId,
          );
        }
        lines = [];
        corruptReason = undefined;
      };

      for (const raw of selectRows.iterate() as Iterable<LegacyLineageRow>) {
        if (raw.snapshot_id !== currentSnapshotId) {
          if (currentSnapshotId !== undefined) finalize(currentSnapshotId);
          currentSnapshotId = raw.snapshot_id;
          lines = [];
          corruptReason = undefined;
          expectedLineNumber = 1;
        }
        const meta = pending.get(currentSnapshotId);
        if (meta === undefined) continue;
        if (corruptReason !== undefined) continue;
        if (raw.line_number !== expectedLineNumber) {
          corruptReason = `legacy row line_number ${String(raw.line_number)} is not contiguous at expected ${expectedLineNumber}`;
          continue;
        }
        expectedLineNumber++;
        const lineId = parseLegacyLineId(raw.line_id);
        if (lineId === null) {
          corruptReason = `invalid legacy line_id ${String(raw.line_id)} at line ${raw.line_number}`;
          continue;
        }
        const canonHash = parseLegacyDigest(raw.canon_hash);
        if (canonHash === null) {
          corruptReason = `invalid legacy canon_hash ${String(raw.canon_hash)} at line ${raw.line_number}`;
          continue;
        }
        const rawHash = raw.raw_hash === null ? null : parseLegacyDigest(raw.raw_hash);
        if (raw.raw_hash !== null && rawHash === null) {
          corruptReason = `invalid legacy raw_hash ${String(raw.raw_hash)} at line ${raw.line_number}`;
          continue;
        }
        if (!isAnchorSpelling(raw.anchor)) {
          corruptReason = `invalid legacy anchor ${String(raw.anchor)} at line ${raw.line_number}`;
          continue;
        }
        lines.push({ lineId, canonHash, rawHash, anchor: raw.anchor });
      }
      if (currentSnapshotId !== undefined) finalize(currentSnapshotId);
      for (const [snapshotId, meta] of pending) {
        if (meta.lineCount === 0) {
          updateEmpty.run(snapshotId);
        } else {
          quarantined.push({
            snapshotId,
            path: meta.path,
            snapshotHash: meta.snapshotHash,
            reason: `no legacy lineage rows for a ${meta.lineCount}-line snapshot`,
          });
        }
      }
    }
    quarantineSnapshots(db, quarantined);
    db.exec("DROP TABLE line_lineage");
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        reportDiagnostic(
          "snapshot-lineage",
          "[snapshot-lineage] failed to rollback lineage migration:",
          rollbackError,
        );
      }
    }
    throw error;
  }
}

/**
 * Transactional, idempotent migration from legacy packed lineage rows to chunked
 * manifests (#456), run on the stamp-due slow path only (a reopened v18 store does
 * zero writes). Each packed row is validated, cut into 1024-line chunks, deduped into
 * `lineage_chunks`, and swapped for its manifest under an optimistic
 * `lineage_mode IS NULL` guard — all in one transaction, so a failure leaves every
 * packed row readable exactly as before. Rows whose packed bytes do not validate are
 * left packed (their reads already fail closed and heal by content hash).
 */
export function migrateLineageToChunked(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  if (!columnExists(db, "file_snapshots", "lineage")) return;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456
  if (columnExists(db, "file_snapshots", "lineage_mode") && tableExists(db, "lineage_chunks")) {
    const pending = db
      .prepare(
        "SELECT 1 FROM file_snapshots WHERE lineage IS NOT NULL AND lineage_mode IS NULL LIMIT 1",
      )
      .get();
    if (pending === undefined) return;
  }
  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS lineage_chunks (" +
        "chunk_hash BLOB PRIMARY KEY, " +
        "data BLOB NOT NULL" +
        ")",
    );
    if (!columnExists(db, "file_snapshots", "lineage_mode")) {
      // pi-lens-ignore: sql-injection -- fixed identifier; no external input
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage_mode TEXT");
    }
    const rows = db
      .prepare(
        "SELECT snapshot_id, lineage, line_count FROM file_snapshots " +
          "WHERE lineage IS NOT NULL AND lineage_mode IS NULL",
      )
      .all() as { snapshot_id: number; lineage: Uint8Array | null; line_count: number }[];
    const update = db.prepare(
      "UPDATE file_snapshots SET lineage = ?, lineage_mode = ? " +
        "WHERE snapshot_id = ? AND lineage_mode IS NULL",
    );
    for (const row of rows) {
      const packed = validateSnapshotLineageBlob(row.lineage, row.line_count);
      if (packed === null) continue;
      const manifest = persistLineageChunks(db, packed, undefined, {
        anchorsValidated: true,
      });
      update.run(manifest, SNAPSHOT_LINEAGE_CHUNKED_MODE, row.snapshot_id);
    }
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch (rollbackError: unknown) {
        reportDiagnostic(
          "snapshot-lineage",
          "[snapshot-lineage] failed to rollback chunked lineage migration:",
          rollbackError,
        );
      }
      clearValidatedLineageChunkCache(db);
    }
    throw error;
  }
}
