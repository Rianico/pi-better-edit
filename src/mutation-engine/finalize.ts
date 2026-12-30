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
import { LineTable } from "../hashline/line-table.js";
import type { ResolvedRange, ServedRow } from "../serve-render.js";
import { getSnapshotView } from "../snapshot-store";
import type { SpanMode } from "../span-mode-config.js";
import type { MutateLoopState } from "./mutate-loop.js";
import type { TurnFileState } from "./turn-state.js";
import type { ForeignCutRecord, ProcessedEditFile } from "./types.js";

export interface FinalizeInput {
  state: MutateLoopState;
  path: string;
  /** The one stage context: store, session, served view, preview flag, and the load's original content/lines/hashes all live here. */
  turn: TurnFileState;
  bom: string;
  originalEnding: LineEnding;
  effectiveEnding: ResolvedEffectiveEol;
  endingCounts: LineEndingCounts;
  foreignCuts: ForeignCutRecord[];
  spanMode: SpanMode;
}

export async function finalizeMutation(input: FinalizeInput): Promise<ProcessedEditFile> {
  const {
    state,
    path,
    turn,
    bom,
    originalEnding,
    effectiveEnding,
    endingCounts,
    foreignCuts,
    spanMode,
  } = input;
  const absolutePath = turn.absolutePath;
  const store = turn.store;
  const sessionKey = turn.sessionKey;
  const isPreview = turn.isPreview;
  const served = turn.served;
  const originalNormalized = turn.originalContent;
  const originalHashes = [...turn.originalHashes];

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
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the constructor already validated the load view's identity, epoch, and digest binding against the loaded content; here it is adopted only when that same view names this result (a revert/no-op back to the loaded bytes), never re-validated.
    const turnView = turn.snapshotView;
    const threadedView =
      turnView !== undefined &&
      turnView.snapshotHash === resultSnapshotHash &&
      turnView.lineCount === resultHashes.length
        ? turnView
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
        servedCanonDigests: turn.canonDigests,
        servedEvidence: turn.servedEvidence,
        store,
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
    delta: baseTable.lines.length - turn.originalLineCount,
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
    originalLines: turn.originalLines,
    ...(snapshotView !== undefined ? { snapshotView } : {}),
    ...(spanMode === "hint" ? { served } : {}),
  };
}
