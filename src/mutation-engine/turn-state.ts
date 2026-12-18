/**
 * Turn-scoped file state for one edit call: the content-version line table, the served,
 * canon and blocked views, and the one lease identity source a batch shares. Nothing here
 * outlives the turn.
 */
import { isExpiredActiveLease, type HashStore } from "../hash-store.js";
import { canonicalAnchorPath } from "../hashline/hash-identity.js";
import type { LeaseSpanSource, OutlineFoldRange } from "../hashline/resolve.js";
import { xxh32 } from "../hashline/hasher.js";
import { LineTable, type LineSpliceSpan } from "../hashline/line-table.js";
import { splitLines } from "../utils.js";
import { lineIdsByLine, isCurrentSnapshotEpoch, positionsByIdentity } from "../snapshot-store";
import {
  buildServedAnchorEvidence,
  type ServedAnchorEvidence,
} from "../served-session/serve-render.js";
import {
  loadAnchorHomes,
  loadLeases,
  loadOutlineFolds,
  type ServedLease,
} from "../served-session/session.js";

function activeLeases(
  store: HashStore,
  sessionKey: string,
  absolutePath: string,
): Map<string, ServedLease> {
  const byAnchor = new Map<string, ServedLease>();
  // Ref: docs/.archive_adrs/0045-ttl-ends-lease-resolution.md
  const now = Date.now();
  for (const lease of loadLeases(store, sessionKey, absolutePath)) {
    if (!isCurrentSnapshotEpoch(lease.served_snapshot_hash)) continue;
    if (isExpiredActiveLease(lease, now)) continue;
    byAnchor.set(lease.anchor, lease);
  }
  return byAnchor;
}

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
  usePositionsByIdentity?: boolean;
}

export class TurnFileState {
  readonly store: HashStore;
  readonly sessionKey: string;
  readonly absolutePath: string;
  readonly served: (string | null)[];
  readonly canonDigests: (string | null)[];
  readonly servedEvidence: ServedAnchorEvidence;
  readonly blockedHashes: Set<string>;
  readonly isPreview: boolean;
  private readonly leasedPositions = new Map<number, number>();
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
    this.blockedHashes = new Set<string>();
    if (input.retiredHashes !== undefined) {
      for (const hash of input.retiredHashes) this.blockedHashes.add(hash);
    }
    if (input.blockedHashes !== undefined) {
      for (const hash of input.blockedHashes) this.blockedHashes.add(hash);
    }
    const lines = input.lines ?? splitLines(input.content);
    this.originalLineCount = lines.length;
    const lineIds =
      input.lineIds ?? lineIdsByLine(this.store, this.absolutePath, input.content, lines);
    this.table = LineTable.fromLines({
      content: input.content,
      lines,
      anchors: input.anchors,
      lineIds,
      blockedHashes: this.blockedHashes,
    });

    const byAnchor = activeLeases(this.store, this.sessionKey, this.absolutePath);
    const leasedIds = new Set<number>();
    for (const lease of byAnchor.values()) leasedIds.add(lease.line_id);
    if (input.usePositionsByIdentity === true) {
      for (const [lineId, line] of positionsByIdentity(
        this.store,
        this.absolutePath,
        input.content,
      )) {
        if (leasedIds.has(lineId)) this.leasedPositions.set(lineId, line);
      }
    } else if (leasedIds.size > 0) {
      for (let index = 0; index < lineIds.length; index++) {
        const id = lineIds[index];
        if (typeof id === "number" && leasedIds.has(id)) {
          this.leasedPositions.set(id, index + 1);
        }
      }
    }
    // Ref: docs/adr/0016-outline-mode-point-anchors.md
    const outlineFolds: OutlineFoldRange[] = loadOutlineFolds(
      this.store,
      this.sessionKey,
      this.absolutePath,
    );
    const { store, sessionKey, absolutePath } = this;
    const currentSnapshotHash = (): string => this.table.snapshotHash();
    this.leaseSource = {
      get currentSnapshotHash(): string {
        return currentSnapshotHash();
      },
      leaseFor: (anchor) => {
        const lease = byAnchor.get(anchor);
        if (!lease) return undefined;
        return {
          lineId: lease.line_id,
          canonHash: lease.canon_hash,
          servedSnapshotHash: lease.served_snapshot_hash,
          servedLineNumber: lease.served_line_number,
          retiredAt: lease.retired_at,
        };
      },
      rebasedLineOf: (lineId) => this.leasedPositions.get(lineId),
      anchorHomes: (anchor) =>
        loadAnchorHomes(store, sessionKey, anchor).filter((home) => home !== absolutePath),
      ...(outlineFolds.length > 0 ? { outlineFolds } : {}),
    };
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
}
