/**
 * SAFETY: Finalize-and-drift owner — the EOL rewrite disclosure, the working-buffer anchors
 * with committed-snapshot adoption, the interval-aware drift scan, and the plan envelope the
 * Persist phase writes. Serves the Finalize and Drift phases.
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
import { LineTable } from "../hashline/line-table.js";
import type { ResolvedRange, ServedRow } from "../served-session/serve-render.js";
import { getSnapshotView, isCurrentSnapshotEpoch, rowBoundLoadedViewMeta } from "../snapshot-store";
import type { SpanMode } from "../span-mode-config.js";
import { splitLines } from "../utils.js";
import type { MutateLoopState } from "./mutate-loop.js";
import type { TurnFileState } from "./turn-state.js";
import type { ForeignCutRecord, ProcessedEditFile } from "./types.js";

export interface FinalizeInput {
  state: MutateLoopState;
  path: string;
  absolutePath: string;
  originalNormalized: string;
  originalLines?: readonly string[];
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
  turn?: TurnFileState;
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
    turn,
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

  let snapshotView: import("../snapshot-lineage.js").LoadedSnapshotView | undefined;
  let currentIds: (number | null)[] = state.lineIds;
  const result = state.content;
  const baseTable = state.lineTable ?? LineTable.fromContent(result, state.hashes, state.lineIds);
  let resultHashes = state.hashes;
  if (state.appliedCount > 0 && state.lastApplied) {
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the mutate loop already derived the anchors finalize commits, including the rare removed-hash probe-hint variant, so no second full-file pass runs here (#406).
    resultHashes = state.lastApplied.resultHashes;
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the snapshot committed for this exact content is the identity every read serves, so it outranks an anchor a tombstone just forced away from.
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — a preview reads the same identity but never cleans up: the corrupt-row policy is "keep", so an unpersisted turn cannot delete a row it never owned.
    const resultSnapshotHash = baseTable.snapshotHash();
    const threadedMeta = rowBoundLoadedViewMeta(turn?.snapshotView);
    const threadedView =
      turn?.snapshotView !== undefined &&
      threadedMeta !== null &&
      threadedMeta.path === absolutePath &&
      threadedMeta.snapshotHash === resultSnapshotHash &&
      threadedMeta.snapshotId === turn.snapshotView.snapshotId &&
      isCurrentSnapshotEpoch(turn.snapshotView.snapshotHash) &&
      turn.snapshotView.snapshotHash === resultSnapshotHash &&
      turn.snapshotView.lineCount === resultHashes.length
        ? turn.snapshotView
        : undefined;
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — threaded load view preferred when row-brand valid; committed lookup fallback only for revert/noop adoption where result content differs from load content.
    const committedView =
      threadedView ??
      getSnapshotView(
        store,
        absolutePath,
        result,
        isPreview ? "keep" : "delete",
        resultSnapshotHash,
        baseTable,
      );
    if (committedView !== undefined && committedView.lineCount === resultHashes.length) {
      resultHashes = committedView.anchors();
      currentIds = Array.from(committedView.lineIds());
      snapshotView = committedView;
    }
  }
  const resultLineIds = isPreview
    ? Array.from<number | null>({ length: baseTable.lines.length }).fill(null)
    : currentIds;

  let driftNotice: string | undefined;
  let driftServedRows: ServedRow[] = [];
  if (!isPreview && state.union.startLine !== Infinity) {
    const resultLines = baseTable.lines;
    try {
      const drift = await scanDrift({
        sessionKey,
        served,
        resultHashes,
        resultLines,
        contentHash: baseTable.snapshotHash(),
        intervals: state.editedIntervals,
        path: absolutePath,
        ...(turn !== undefined ? { servedCanonDigests: turn.canonDigests } : {}),
        ...(turn !== undefined ? { servedEvidence: turn.servedEvidence } : {}),
        // Ref: https://github.com/Rianico/pi-better-edit/issues/422 — lazy provider: a clean edit with no missing served row never pays the canon pass.
        resultCanonHashes: () => baseTable.canonHashes(),
      });
      if (drift !== undefined) {
        driftNotice = drift.text;
        driftServedRows = drift.rows;
      }
    } catch (error) {
      reportDiagnostic("mutation-engine", "Failed to compute drift notice:", error);
    }
  }

  // Ref: https://github.com/Rianico/pi-better-edit/issues/422 — constructed after the drift scan so a lazy canon pass cached on `baseTable` is shared with the snapshot materialization copy instead of running twice.
  const resultTable = baseTable.withIdentity(resultHashes, resultLineIds);

  const unionRange: ResolvedRange = {
    startLine: state.union.startLine === Infinity ? 1 : state.union.startLine,
    endLine: state.union.endLine === -Infinity ? 1 : state.union.endLine,
    startHash: state.union.startHash,
    endHash: state.union.endHash,
    delta:
      baseTable.lines.length -
      (turn !== undefined ? turn.originalLineCount : splitLines(originalNormalized).length),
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
    resultLineTable: resultTable,
    ...(input.originalLines !== undefined ? { originalLines: input.originalLines } : {}),
    ...(snapshotView !== undefined ? { snapshotView } : {}),
    ...(spanMode === "hint" ? { served } : {}),
  };
}
