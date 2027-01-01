/**
 * SAFETY: ServedSession types — typed boundary for the deep session seam.
 *
 * Vocabulary: served state, session, drift, drift notice, anchor — see GLOSSARY.md.
 * Keeps fact authority (what this session saw) inside the module.
 */

import type { ServedRow } from "../serve-render.js";
import type { OutlineFoldRange } from "../hashline/resolve.js";

/**
 * SAFETY: one served row's fact for this (session, path) — no canon text: canon evidence is derived
 * from the leases that carry it (`served_leases.canon_hash`), so nothing here duplicates it (#151).
 */
export type ServedEntry = { position: number; hash: string | null };

export type ServeRecordPolicy = "live" | "preview";

/**
 * SAFETY: SessionHandle — deep interface for one (session, path) pair.
 *
 * All storage concerns (sessionKey threading, HashStore, SQLite batching,
 * patchServed healing, truncation, reported-set, TTL) stay inside.
 * External seam is 3 conceptual ops: load / record / checkDrift,
 * expanded to 7 typed methods for current call sites without widening to 25.
 * @public Intentional surface (knip): the handle contract returned by
 * createSessionHandle — consumers hold it via inference, so no static import
 * names it, but the signature is the seam external call sites program against.
 */
export interface SessionHandle {
  /** SAFETY: Canonical absolute path this handle owns. */
  readonly path: string;
  /** SAFETY: Session id this handle is scoped to. */
  readonly sessionKey: string;

  /** SAFETY: Load served hashes for this (session,path). */
  load(): Promise<(string | null)[]>;
  /**
   * SAFETY: canon digests parallel to `load()`, derived from the leases of the rows it names. A
   * position whose anchor holds no lease reads `null`: no lease means no evidence (#151).
   */
  loadCanonDigests(): Promise<(string | null)[]>;
  /** SAFETY: Load epoch snapshotId. */
  loadEpochId(): Promise<string | undefined>;
  /** SAFETY: Load blocked hashes (retired hashes) for this epoch. */
  loadBlockedHashes(): Promise<Set<string>>;
  /** SAFETY: Retire hashes (add to the blocked hashes). */
  retire(hashes: Iterable<string>): Promise<void>;
  /** SAFETY: Record arbitrary served rows (position → hash). */
  record(rows: ServedEntry[]): Promise<void>;
  /** SAFETY: Grant `served_leases` identities for already-materialized rows (undo re-serve). */
  recordLeases(rows: ServedEntry[], contentHash: string): Promise<void>;
  /** SAFETY: Record with truncation (lineCount + optional clearFrom + served content hash). */
  recordTruncated(
    rows: ServedEntry[],
    lineCount: number,
    clearFrom?: number,
    contentHash?: string,
  ): Promise<void>;
  /** SAFETY: High-level diff recording: planServeRecording inside, no caller-side plan. */
  recordDiff(
    servedRows: ServedRow[],
    opts: {
      /**
       * Committed `file_snapshots.snapshot_hash` of the content served; binds the leases granted.
       * Absent when the materialization transaction already granted them (spec §3.1.2 step 5) —
       * the record is then mirror-only.
       */
      contentHash?: string;
      resultLineCount?: number;
      firstChangedLine?: number;
      lastChangedLine?: number;
      /**
       * SAFETY: mirror-binding only — `contentHash` may still bind the served mirror dense, but no
       * lease grant runs: the caller's materialization transaction already granted (sparsely) the
       * leases this lockstep record mirrors (#455). Distinct from `contentHash` being absent, which
       * also suppresses the grant but cannot bind the mirror.
       */
      mirrorOnly?: boolean;
    },
  ): Promise<void>;
  /** SAFETY: Serve-feedback recording — preview is no-op per policy (keel: recovery stays inside). */
  recordServeFeedback(
    rows: ServedRow[],
    policy: ServeRecordPolicy,
    lineCount?: number,
    contentHash?: string,
  ): Promise<void>;
  /** SAFETY: Low-level full epoch record (used by read path for atomically persisting hashes+snapshotId+blockedHashes set). */
  recordEpoch(input: {
    rows: ServedEntry[];
    lineCount?: number;
    fullReadHashes?: readonly string[];
    snapshotId?: string;
    /** Committed `file_snapshots.snapshot_hash` of the content served; binds the leases granted. */
    contentHash?: string;
    isFullRead?: boolean;
    /**
     * Anchors the read alignment retired while serving this page (deleted lines). They are added to the
     * session's tombstone set — after the full-read clear, or after the partial read's displaced hashes —
     * so a later fresh allocation cannot hand one out again.
     */
    blockedHashes?: Iterable<string>;
    /** SAFETY: mirror-binding only — skip the lease grant; the read pipeline's materialization already granted these rows (#455). */
    mirrorOnly?: boolean;
  }): Promise<void>;
  /** SAFETY: Drift: clear reported set (e.g. after a fresh read). */
  clearDrift(): Promise<void>;
  /** SAFETY: Drift: load already-reported hashes. */
  driftReported(): Promise<Set<string>>;
  /** SAFETY: Drift: mark hashes as reported. */
  markDriftReported(hashes: string[]): Promise<void>;
  /** SAFETY: Fold-gate: load outline fold ranges hiding unserved lines for this (session, path). */
  loadOutlineFolds(): Promise<readonly OutlineFoldRange[]>;
  /** SAFETY: Fold-gate: replace the outline fold record; an empty array clears it. */
  recordOutlineFolds(folds: readonly OutlineFoldRange[]): Promise<void>;
}
