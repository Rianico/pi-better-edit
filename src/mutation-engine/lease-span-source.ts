/**
 * SAFETY: Shared lease-identity source owner — the single construction path for both the turn-state
 * source (dynamic positions and snapshot hash as a batch advances) and the static edit-source view.
 * Leases and outline folds load once per source; anchor homes load lazily in one session-wide query
 * and are cached for the turn.
 */
import { isExpiredActiveLease, type HashStore } from "../hash-store.js";
import type { LeaseSpanSource, OutlineFoldRange } from "../hashline/resolve.js";
import { isCurrentSnapshotEpoch } from "../snapshot-store";
import {
  loadAnchorHomesForSession,
  loadLeases,
  loadOutlineFolds,
  type ServedLease,
} from "../served-session/session.js";

/** Active, current-epoch leases for one (session, path), keyed by anchor. */
export function activeLeasesByAnchor(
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

export interface LeaseSpanSourceInit {
  store: HashStore;
  sessionKey: string;
  absolutePath: string;
  /** Preloaded active leases when the caller already read them; otherwise loaded once here. */
  leases?: ReadonlyMap<string, ServedLease>;
  currentSnapshotHash: () => string;
  rebasedLineOf: (lineId: number) => number | undefined;
}

export function createLeaseSpanSource(init: LeaseSpanSourceInit): LeaseSpanSource {
  const leases =
    init.leases ?? activeLeasesByAnchor(init.store, init.sessionKey, init.absolutePath);
  // Ref: docs/adr/0016-outline-mode-point-anchors.md
  const outlineFolds: readonly OutlineFoldRange[] = loadOutlineFolds(
    init.store,
    init.sessionKey,
    init.absolutePath,
  );
  let anchorHomes: Map<string, string[]> | undefined;
  return {
    get currentSnapshotHash(): string {
      return init.currentSnapshotHash();
    },
    leaseFor: (anchor) => {
      const lease = leases.get(anchor);
      if (lease === undefined) return undefined;
      return {
        lineId: lease.line_id,
        canonHash: lease.canon_hash,
        servedSnapshotHash: lease.served_snapshot_hash,
        servedLineNumber: lease.served_line_number,
        retiredAt: lease.retired_at,
      };
    },
    rebasedLineOf: (lineId) => init.rebasedLineOf(lineId),
    anchorHomes: (anchor) => {
      anchorHomes ??= loadAnchorHomesForSession(init.store, init.sessionKey);
      const homes = anchorHomes.get(anchor);
      if (homes === undefined) return [];
      return homes.filter((home) => home !== init.absolutePath);
    },
    ...(outlineFolds.length > 0 ? { outlineFolds } : {}),
  };
}
