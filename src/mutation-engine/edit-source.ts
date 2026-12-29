/**
 * SAFETY: Edit-source owner — the load/lease boundary of the mutation
 * pipeline: reading the file into the normalized edit view, building the
 * read-only lease identity source, and the session-key admission check.
 * Vocabulary (GLOSSARY.md): serve, served state, lease, span — preserved.
 */

import { readNormFile } from "../file-reader.js";
import { splitLines } from "../utils.js";
import { SERVED_MAX_LINES } from "../constants.js";
import type { LineEnding, LineEndingCounts } from "../edit-diff.js";
import type { HashStore } from "../hash-store.js";
import type { SnapshotChecksumHolder } from "../hashline/canon-epoch.js";
import type { LeaseSpanSource } from "../hashline/resolve.js";
import { createSessionHandle } from "../served-session/session.js";
import { snapshotHashFor, positionsByIdentity } from "../snapshot-store";
import { DomainError } from "../domain-errors.js";
import { createLeaseSpanSource } from "./lease-span-source.js";
import { reportDiagnostic } from "../diagnostics.js";

import type { LoadedSnapshotView } from "../snapshot-lineage.js";
export interface EditFileSource {
  path: string;
  cwd: string;
  signal?: AbortSignal;
  accessMode?: number;
  sessionKey: string;
  store?: HashStore;
  noPersist?: boolean;
}

export interface LoadedEditFile {
  normalized: string;
  lines: string[];
  bom: string;
  originalEnding: LineEnding;
  fileHashes: string[];
  /** Pre-image terminator counts, so the write's EOL choice needs no second decode. */
  endingCounts: LineEndingCounts;
  hadUtf8DecodeErrors: boolean;
  absolutePath: string;
  served: (string | null)[];
  blockedHashes: ReadonlySet<string>;
  /**
   * Anchors the edit load's alignment retired (lines the latest lineage held, this content does not). The
   * pipeline tombstones them, so a drifted edit cannot leave a deleted line's anchor reusable.
   */
  retiredHashes: ReadonlySet<string>;
  canonDigests: (string | null)[];
  snapshotHash?: string;
  snapshotView?: LoadedSnapshotView;
  canonHashes?: Uint32Array;
  rawHashes?: Uint32Array;
  /** Aligned/cache-hit line identities from the load's one hashesFor pass (#453 round-1 M2; present even when persist:false). */
  lineIds?: (number | null)[];
}

export async function loadEditFile(source: EditFileSource): Promise<LoadedEditFile> {
  const {
    normalized,
    lines: decodedLines,
    bom,
    originalEnding,
    fileHashes,
    hadUtf8DecodeErrors,
    retiredHashes,
    absolutePath,
    endingCounts,
    snapshotHash,
    snapshotView,
    canonHashes,
    rawHashes,
    lineIds,
  } = await readNormFile(source.path, source.cwd, {
    ...(source.signal !== undefined ? { signal: source.signal } : {}),
    ...(source.accessMode !== undefined ? { accessMode: source.accessMode } : {}),
    maxLines: SERVED_MAX_LINES,
    ...(source.store !== undefined ? { store: source.store } : {}),
    ...(source.noPersist !== undefined ? { noPersist: source.noPersist } : {}),
  });
  const handle = createSessionHandle(source.sessionKey, absolutePath, source.store);
  const served = await handle.load();
  let blockedHashes: ReadonlySet<string> = new Set();
  let canonDigests: (string | null)[] = [];
  try {
    try {
      blockedHashes = await handle.loadBlockedHashes();
    } catch (error) {
      reportDiagnostic("mutation-engine", "Failed to load legacy blocked hashes for edit:", error);
      blockedHashes = new Set<string>();
    }
    try {
      canonDigests = await handle.loadCanonDigests();
    } catch (error) {
      reportDiagnostic("mutation-engine", "Failed to load served canon digests for edit:", error);
      canonDigests = [];
    }
  } catch (error) {
    reportDiagnostic("mutation-engine", "Failed to load served state for edit:", error);
  }
  return {
    normalized,
    lines: decodedLines ?? splitLines(normalized),
    bom,
    originalEnding,
    fileHashes,
    hadUtf8DecodeErrors,
    endingCounts,
    absolutePath,
    served,
    blockedHashes,
    canonDigests,
    retiredHashes: new Set(retiredHashes),
    ...(snapshotHash !== undefined ? { snapshotHash } : {}),
    ...(snapshotView !== undefined ? { snapshotView } : {}),
    ...(canonHashes !== undefined ? { canonHashes } : {}),
    ...(rawHashes !== undefined ? { rawHashes } : {}),
    ...(lineIds !== undefined ? { lineIds } : {}),
  };
}

/**
 * SAFETY: (ticket-04 §9.5, keel F2) the foreign read-only authority lives here, beside
 * SAFETY: `loadEditFile`, and cannot be mistaken for it: `loadEditFile` forwards `noPersist`
 * SAFETY: verbatim, so reuse would let a foreign read flip into a persisting, lease-retiring
 * SAFETY: load. This entry accepts no such flag, passes the CALLER's store to the served-state
 * SAFETY: load (an injected store must not see a split served view), and records nothing.
 *
 * Assembles one foreign file's served view: the never-persisting read, its served-state load,
 * and the read-only lease identity source — the single place the foreign pre-pass gets these.
 */
export type ForeignServedView = {
  absolutePath: string;
  normalized: string;
  fileLines: string[];
  fileHashes: string[];
  served: (string | null)[];
  source: LeaseSpanSource;
};

/**
 * The foreign source keeps the target's two admission rules: lossy bytes refuse, because the cut
 * materializes span bytes decoded from THIS file and would write destroyed content into the target;
 * and `fileLines` is `splitLines(normalized)`, because `normalized.split("\n")` misaligns the
 * trailing line against `fileHashes` and the leased seam skips `assertAligned`.
 */
export async function loadForeignServedView(input: {
  path: string;
  cwd: string;
  sessionKey: string;
  store: HashStore;
}): Promise<ForeignServedView> {
  const {
    normalized,
    absolutePath,
    fileHashes,
    hadUtf8DecodeErrors,
    snapshotHash,
    snapshotView,
    lineIds,
  } = await readNormFile(input.path, input.cwd, {
    maxLines: SERVED_MAX_LINES,
    store: input.store,
    noPersist: true,
  });
  if (hadUtf8DecodeErrors) {
    throw new DomainError("E_LOSSY_TEXT", { path: absolutePath });
  }
  const served = await createSessionHandle(input.sessionKey, absolutePath, input.store).load();
  const source = leaseSpanSource({
    store: input.store,
    sessionKey: input.sessionKey,
    absolutePath,
    content: normalized,
    ...(snapshotHash !== undefined ? { snapshotHash } : {}),
    ...(snapshotView !== undefined ? { snapshotView } : {}),
    ...(lineIds !== undefined ? { currentIds: lineIds } : {}),
  });
  return {
    absolutePath,
    normalized,
    fileLines: splitLines(normalized),
    fileHashes,
    served,
    source,
  };
}

/**
 * Builds the read-only lease identity source for one edit (spec §3.1.1). Leases come straight from
 * `served_leases` through the shared `createLeaseSpanSource`; the `line_id` -> current-line map comes
 * from the working buffer's own identity map when one is in flight (a chained batch edit), else from
 * `line_lineage(C)` when the edit load path materialized C, else from an in-memory
 * `pairSnapshots(S_latest, content)` for preview. Nothing is written: the edit path never re-stamps a
 * lease. A lease from a superseded snapshot epoch — anchor generation or canon version (#339) — is
 * never honoured, because the open-time sweep cannot cover rows written after it and a prior canon's
 * `line_id` pairing is not evidence under today's canon; `anchorHomes` loads the session's homes once
 * on first use, so the happy path pays nothing.
 */
export function leaseSpanSource(input: {
  store: HashStore;
  sessionKey: string;
  absolutePath: string;
  content: string;
  currentIds?: (number | null)[];
  lineIds?: readonly (number | null)[];
  snapshotHash?: string;
  snapshotView?: LoadedSnapshotView;
  snapshotHashHolder?: SnapshotChecksumHolder;
}): LeaseSpanSource {
  const currentIds =
    input.currentIds ?? (input.lineIds !== undefined ? [...input.lineIds] : undefined);
  const snapshotHash = input.snapshotHash ?? snapshotHashFor(input.content);
  const positions = currentIds
    ? identityPositions(currentIds)
    : positionsByIdentity(
        input.store,
        input.absolutePath,
        input.content,
        snapshotHash,
        input.snapshotView,
        input.snapshotHashHolder,
      );
  return createLeaseSpanSource({
    store: input.store,
    sessionKey: input.sessionKey,
    absolutePath: input.absolutePath,
    currentSnapshotHash: () => snapshotHash,
    rebasedLineOf: (lineId) => positions.get(lineId),
  });
}

/**
 * The pipeline never mints a session key (#165): a key that was never served anything makes every
 * lease lookup miss and surfaces a misleading E_UNKNOWN_ANCHOR, so a missing session fails here,
 * at the boundary, with the real cause.
 */
export function requireSessionKey(sessionKey: string | undefined): string {
  if (!sessionKey) {
    throw new Error("edit pipeline requires options.sessionKey — entrypoints must carry a session");
  }
  return sessionKey;
}

/**
 * Inverts a working buffer's `line_id` map into the `line_id` -> current-line lookup the lease seam
 * consumes. `null` marks a line the batch created, which carries no identity to resolve yet.
 */
function identityPositions(currentIds: readonly (number | null)[]): Map<number, number> {
  const positions = new Map<number, number>();
  for (let index = 0; index < currentIds.length; index++) {
    const lineId = currentIds[index];
    if (typeof lineId === "number") positions.set(lineId, index + 1);
  }
  return positions;
}
