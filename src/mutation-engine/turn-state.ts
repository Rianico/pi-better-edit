/**
 * Turn-scoped file state for one edit call: the content-version line table, the served,
 * canon and blocked views, and the one lease identity source a batch shares. Nothing here
 * outlives the turn.
 */
import type { HashStore } from "../hash-store.js";
import { canonicalAnchorPath } from "../hashline/anchor-allocator.js";
import { fillLineDigests } from "../hashline/canon-epoch.js";
import type { LeaseSpanSource } from "../hashline/resolve.js";
import { xxh32 } from "../hashline/hasher.js";
import { type SnapshotChecksumHolder } from "../hashline/canon-epoch.js";
import { LineTable, type LineSpliceSpan } from "../hashline/line-table.js";
import { splitLines } from "../utils.js";
import {
  digestsMatchLines,
  isCurrentSnapshotEpoch,
  lineIdsByLine,
  rowBoundLoadedViewMeta,
  snapshotHashFor,
} from "../snapshot-store";
import { buildServedAnchorEvidence, type ServedAnchorEvidence } from "../serve-render.js";
import { activeLeasesByAnchor, createLeaseSpanSource } from "./lease-span-source.js";
import type { LoadedSnapshotView } from "../snapshot-lineage.js";

export interface TurnFileStateInput {
  store: HashStore;
  sessionKey: string;
  absolutePath: string;
  content: string;
  lines?: readonly string[];
  anchors: readonly string[];
  served: (string | null)[];
  canonDigests: (string | null)[];
  blockedHashes?: Iterable<string>;
  retiredHashes?: Iterable<string>;
  lineIds?: readonly (number | null)[];
  isPreview?: boolean;
  snapshotHash?: string;
  snapshotView?: LoadedSnapshotView;
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
  snapshotHashHolder?: SnapshotChecksumHolder;
}

/** Cheap content-binding check for view-seeded digests (#453 round-2): the view's canon (and raw, when the row carries raw evidence) must reproduce `lines` exactly before either seeds the table. */
function viewDigestsMatchLines(
  lines: readonly string[],
  canonHashes: Uint32Array,
  rawHashes: Uint32Array | undefined,
): boolean {
  if (rawHashes !== undefined) return digestsMatchLines(lines, canonHashes, rawHashes);
  if (canonHashes.length !== lines.length) return false;
  const expectedCanon = new Uint32Array(lines.length);
  const expectedRaw = new Uint32Array(lines.length);
  fillLineDigests(lines, expectedCanon, expectedRaw);
  for (let index = 0; index < lines.length; index++) {
    if (canonHashes[index] !== expectedCanon[index]) return false;
  }
  return true;
}

/**
 * Validate every supplied digest seed against `lines` (#453 round-3): a pair is kept only when
 * `digestsMatchLines` reproduces the lines exactly; a single supplied array is kept only when
 * it matches on its own. Anything mismatched is dropped (never seeded), so a stale caller cache
 * cannot poison the table — the view digests or a fresh fill take its place.
 */
function validatedSuppliedDigests(
  lines: readonly string[],
  canonHashes: Uint32Array | undefined,
  rawHashes: Uint32Array | undefined,
): { canonHashes?: Uint32Array; rawHashes?: Uint32Array } | undefined {
  if (canonHashes !== undefined && rawHashes !== undefined) {
    return digestsMatchLines(lines, canonHashes, rawHashes)
      ? { canonHashes, rawHashes }
      : undefined;
  }
  if (canonHashes !== undefined) {
    return viewDigestsMatchLines(lines, canonHashes, undefined) ? { canonHashes } : undefined;
  }
  if (rawHashes !== undefined) {
    if (rawHashes.length !== lines.length) return undefined;
    const expectedCanon = new Uint32Array(lines.length);
    const expectedRaw = new Uint32Array(lines.length);
    fillLineDigests(lines, expectedCanon, expectedRaw);
    for (let index = 0; index < lines.length; index++) {
      if (rawHashes[index] !== expectedRaw[index]) return undefined;
    }
    return { rawHashes };
  }
  return undefined;
}
/** Elementwise equality for two same-length digest words (#453 round-3 follow-up: the cheap view-vs-supplied compare that replaces a second whole-file digest fill). */
function digestWordsEqual(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

/**
 * The decoded view digests when already-validated supplied digests bound them (#453 round-3
 * follow-up): supplied digests are a deterministic function of `lines`, so a view whose
 * digests equal the validated supplied words matches `lines` too — no second fill. Shapes
 * the supplied words cannot bound (raw-only supplied, or a raw-bearing view under canon-only
 * supplied) drop the view conservatively; the no-supplied path still fills and compares.
 */
function viewDigestsBoundBySupplied(
  decoded: { canonHashes: Uint32Array; rawHashes: Uint32Array | undefined },
  supplied: { canonHashes?: Uint32Array; rawHashes?: Uint32Array },
): { canonHashes: Uint32Array; rawHashes: Uint32Array | undefined } | undefined {
  if (supplied.canonHashes !== undefined && supplied.rawHashes !== undefined) {
    return digestWordsEqual(decoded.canonHashes, supplied.canonHashes) &&
      (decoded.rawHashes === undefined || digestWordsEqual(decoded.rawHashes, supplied.rawHashes))
      ? decoded
      : undefined;
  }
  if (supplied.canonHashes !== undefined) {
    return decoded.rawHashes === undefined &&
      digestWordsEqual(decoded.canonHashes, supplied.canonHashes)
      ? decoded
      : undefined;
  }
  return undefined;
}
export class TurnFileState {
  readonly store: HashStore;
  readonly sessionKey: string;
  readonly absolutePath: string;
  /** The normalized pre-batch content this turn loaded; the mutate loop diffs its working buffer against it to know the buffer changed. */
  readonly originalContent: string;
  /** The pre-batch lines and anchors, frozen at construction: `advance` replaces the table, these never move. */
  readonly originalLines: readonly string[];
  readonly originalHashes: readonly string[];
  readonly served: (string | null)[];
  readonly canonDigests: (string | null)[];
  readonly servedEvidence: ServedAnchorEvidence;
  readonly blockedHashes: Set<string>;
  /** The load-alignment retirements alone, before the batch grows `blockedHashes` with its own removals. */
  readonly retiredHashes: ReadonlySet<string>;
  readonly isPreview: boolean;
  /** The load view this state actually consumed (branded, hash-equal, digest-verified #453 round-2); `undefined` when seeding fell back to lookup/fresh hashing. Threaded to finalize/upsert. */
  readonly snapshotView: LoadedSnapshotView | undefined;
  private readonly leasedPositions = new Map<number, number>();
  /** Pre-batch line_id -> pre-batch line, frozen at construction; the changed-buffer refusal's baseline mapping. */
  private readonly baselineLineById = new Map<number, number>();
  private readonly leaseSource: LeaseSpanSource;
  private table: LineTable;
  private pathSeedCache: number | undefined;
  readonly originalLineCount: number;
  constructor(input: TurnFileStateInput) {
    this.store = input.store;
    this.sessionKey = input.sessionKey;
    this.absolutePath = input.absolutePath;
    this.served = input.served;
    this.canonDigests = input.canonDigests;
    this.isPreview = input.isPreview === true;
    this.servedEvidence = buildServedAnchorEvidence(input.served, input.canonDigests);
    this.retiredHashes = new Set<string>(input.retiredHashes ?? []);
    this.blockedHashes = new Set<string>();
    if (input.retiredHashes !== undefined) {
      for (const hash of input.retiredHashes) this.blockedHashes.add(hash);
    }
    if (input.blockedHashes !== undefined) {
      for (const hash of input.blockedHashes) this.blockedHashes.add(hash);
    }
    const lines = input.lines ?? splitLines(input.content);
    this.originalLineCount = lines.length;
    const suppliedDigests = validatedSuppliedDigests(lines, input.canonHashes, input.rawHashes);
    const expectedHash = input.snapshotHash ?? snapshotHashFor(input.content);
    const view = input.snapshotView;
    const viewMeta = rowBoundLoadedViewMeta(view);
    const viewIdentityValid =
      view !== undefined &&
      viewMeta !== null &&
      viewMeta.path === this.absolutePath &&
      viewMeta.snapshotHash === expectedHash &&
      view.snapshotHash === expectedHash &&
      viewMeta.snapshotId === view.snapshotId &&
      view.lineCount === lines.length &&
      isCurrentSnapshotEpoch(view.snapshotHash);
    const decodedViewDigests = viewIdentityValid ? view!.digests() : undefined;
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — at most one whole-file digest fill validates this turn's seeds: validated supplied digests bound the view by comparison; with no supplied digests the view itself is filled-and-compared, exactly as round-3.
    const viewDigests =
      decodedViewDigests === undefined
        ? undefined
        : suppliedDigests !== undefined
          ? viewDigestsBoundBySupplied(decodedViewDigests, suppliedDigests)
          : viewDigestsMatchLines(
                lines,
                decodedViewDigests.canonHashes,
                decodedViewDigests.rawHashes,
              )
            ? decodedViewDigests
            : undefined;
    this.snapshotView = viewDigests !== undefined ? view : undefined;
    const lineIds =
      input.lineIds ??
      (viewDigests !== undefined && view !== undefined
        ? Array.from(view.lineIds())
        : lineIdsByLine(
            this.store,
            this.absolutePath,
            input.content,
            lines,
            input.snapshotHash,
            undefined,
            input.snapshotHashHolder,
          ));
    const canonSeed = suppliedDigests?.canonHashes ?? viewDigests?.canonHashes;
    const rawSeed = suppliedDigests?.rawHashes ?? viewDigests?.rawHashes;
    this.table = LineTable.fromLines({
      content: input.content,
      lines,
      anchors: input.anchors,
      lineIds,
      blockedHashes: this.blockedHashes,
      ...(input.snapshotHash !== undefined ? { snapshotHash: input.snapshotHash } : {}),
      ...(canonSeed !== undefined ? { canonHashes: canonSeed } : {}),
      ...(rawSeed !== undefined ? { rawHashes: rawSeed } : {}),
    });
    this.originalContent = input.content;
    this.originalLines = this.table.lines;
    this.originalHashes = this.table.anchors;
    for (let index = 0; index < lineIds.length; index++) {
      const id = lineIds[index];
      if (typeof id === "number") this.baselineLineById.set(id, index + 1);
    }

    const byAnchor = activeLeasesByAnchor(this.store, this.sessionKey, this.absolutePath);
    const leasedIds = new Set<number>();
    for (const lease of byAnchor.values()) leasedIds.add(lease.line_id);
    if (leasedIds.size > 0) {
      for (let index = 0; index < lineIds.length; index++) {
        const id = lineIds[index];
        if (typeof id === "number" && leasedIds.has(id)) {
          this.leasedPositions.set(id, index + 1);
        }
      }
    }
    this.leaseSource = createLeaseSpanSource({
      store: this.store,
      sessionKey: this.sessionKey,
      absolutePath: this.absolutePath,
      leases: byAnchor,
      currentSnapshotHash: () => this.table.snapshotHash(),
      rebasedLineOf: (lineId) => this.leasedPositions.get(lineId),
    });
  }

  get lineTable(): LineTable {
    return this.table;
  }

  pathSeed(): number {
    this.pathSeedCache ??= xxh32(canonicalAnchorPath(this.absolutePath));
    return this.pathSeedCache;
  }

  leaseSpanSource(): LeaseSpanSource {
    return this.leaseSource;
  }

  advance(next: LineTable, spans: readonly LineSpliceSpan[]): void {
    const ordered =
      spans.length <= 1 ? spans : [...spans].sort((a, b) => b.startLine - a.startLine);
    for (const span of ordered) {
      const replaced = span.startLine <= span.endLine ? span.endLine - span.startLine + 1 : 0;
      const delta = span.lines.length - replaced;
      for (const [lineId, pos] of this.leasedPositions) {
        if (replaced > 0 && pos >= span.startLine && pos <= span.endLine) {
          this.leasedPositions.delete(lineId);
        } else if (pos > span.endLine && pos >= span.startLine) {
          this.leasedPositions.set(lineId, pos + delta);
        }
      }
    }
    this.table = next;
  }
  /**
   * Maps a working-buffer line to its pre-batch line through line identity: `undefined` for a
   * line the batch created, and always `undefined` in preview (the buffer never becomes the
   * baseline there). Callers gate on the buffer having changed, as the changed-batch-buffer
   * refusal (ADR-0004) only applies once an earlier item rewrote it.
   */
  baselineLineOf(bufferLine: number): number | undefined {
    if (this.isPreview) return undefined;
    const id = this.table.lineIds[bufferLine - 1];
    return typeof id === "number" ? this.baselineLineById.get(id) : undefined;
  }
}
