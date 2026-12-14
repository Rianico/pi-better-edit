/**
 * SAFETY: Finalize-and-drift owner — the EOL rewrite disclosure, the dense working-buffer
 * hash recompute with committed-snapshot adoption, the interval-aware drift scan, and the
 * plan envelope the Persist phase writes. Serves the Finalize and Drift phases.
 */

import { reportDiagnostic } from "../diagnostics.js";
import { formatWarning } from "../domain-errors.js";
import { scanDrift } from "../drift.js";
import type { LineEnding, LineEndingCounts } from "../edit-diff.js";
import {
  changedTerminatorCount,
  endingName,
  type ResolvedEffectiveEol,
  terminatorKindsUsed,
} from "../eol-config.js";
import type { HashStore } from "../hash-store.js";
import { lineHashes } from "../hashline/hash-identity.js";
import type { ResolvedRange, ServedRow } from "../served-session/serve-render.js";
import { getSnapshot, snapshotHashFor, snapshotIOFor } from "../snapshot-store";
import type { SpanMode } from "../span-mode-config.js";
import { splitLines } from "../utils.js";
import { workingBufferIds } from "./batch-span-gate.js";
import type { MutateLoopState } from "./mutate-loop.js";
import type { ForeignCutRecord, ProcessedEditFile } from "./types.js";

export interface FinalizeInput {
  state: MutateLoopState;
  path: string;
  absolutePath: string;
  originalNormalized: string;
  originalHashes: string[];
  bom: string;
  originalEnding: LineEnding;
  effectiveEnding: ResolvedEffectiveEol;
  endingCounts: LineEndingCounts;
  served: (string | null)[];
  isPreview: boolean;
  sessionKey: string;
  store: HashStore;
  foreignCuts: ForeignCutRecord[];
  spanMode: SpanMode;
}

export async function finalizeMutation(input: FinalizeInput): Promise<ProcessedEditFile> {
  const {
    state,
    path,
    absolutePath,
    originalNormalized,
    originalHashes,
    bom,
    originalEnding,
    effectiveEnding,
    endingCounts,
    served,
    isPreview,
    sessionKey,
    store,
    foreignCuts,
    spanMode,
  } = input;

  const changed = changedTerminatorCount(endingCounts, effectiveEnding.value);
  const eolRewriteWarning =
    changed > 0
      ? formatWarning("W_EOL_REWRITTEN", {
          target: endingName(effectiveEnding.value),
          source: effectiveEnding.source,
          changed,
        })
      : undefined;

  let currentIds: (number | null)[] = state.lineIds;
  const result = state.content;
  let resultHashes = state.hashes;
  const lastApplied = state.lastApplied;
  if (state.appliedCount > 0 && lastApplied) {
    resultHashes = await lineHashes(
      result,
      absolutePath,
      {
        content: lastApplied.content,
        hashes: lastApplied.hashes,
        removedHashes: lastApplied.removedHashes,
      },
      snapshotIOFor(store),
      false,
      state.blockedHashes,
    );
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the snapshot committed for this exact content is the identity every read serves, so it outranks an anchor a tombstone just forced away from.
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — a preview reads the same identity but never cleans up: the corrupt-row policy is "keep", so an unpersisted turn cannot delete a row it never owned.
    const committed = getSnapshot(store, absolutePath, result, isPreview ? "keep" : "delete");
    if (committed !== undefined && committed.length === resultHashes.length) {
      resultHashes = committed;
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the identity names the ADOPTED snapshot, not the working buffer's spliced ids, because downstream leases and undo claims read `line_id` against the committed rows. `workingBufferIds` IS the `positionsByIdentity` inversion.
      currentIds = workingBufferIds(store, absolutePath, result);
    }
  }
  const resultLineIds = isPreview ? [] : currentIds;

  let driftNotice: string | undefined;
  let driftServedRows: ServedRow[] = [];
  if (!isPreview && state.union.startLine !== Infinity) {
    const resultLines = splitLines(result);
    try {
      const drift = await scanDrift({
        sessionKey,
        served,
        resultHashes,
        resultLines,
        contentHash: snapshotHashFor(result),
        intervals: state.editedIntervals,
        path: absolutePath,
      });
      if (drift !== undefined) {
        driftNotice = drift.text;
        driftServedRows = drift.rows;
      }
    } catch (error) {
      reportDiagnostic("mutation-engine", "Failed to compute drift notice:", error);
    }
  }

  const unionRange: ResolvedRange = {
    startLine: state.union.startLine === Infinity ? 1 : state.union.startLine,
    endLine: state.union.endLine === -Infinity ? 1 : state.union.endLine,
    startHash: state.union.startHash,
    endHash: state.union.endHash,
    delta: splitLines(result).length - splitLines(originalNormalized).length,
  };

  return {
    path,
    absolutePath,
    originalNormalized,
    result,
    bom,
    originalEnding,
    effectiveEnding: effectiveEnding.value,
    preImageMixed: terminatorKindsUsed(endingCounts) >= 2,
    eolRewriteWarning,
    warnings: state.warnings,
    originalHashes,
    resultHashes,
    resultLineIds,
    removedHashes: state.removedHashes,
    appliedCount: state.appliedCount,
    noopCount: state.noopCount,
    totalAddedLines: state.totalAddedLines,
    totalRemovedLines: state.totalRemovedLines,
    driftNotice,
    driftServedRows,
    range: unionRange,
    editedIntervals: state.editedIntervals,
    literalDeclarations: state.literalDeclarations,
    foreignCuts,
    ...(spanMode === "hint" ? { served } : {}),
  };
}
