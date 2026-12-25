import { reportDiagnostic } from "../diagnostics.js";
// Ref: docs/adr/0018-mutation-pipeline-phase-ordering-is-the-atomicity-contract.md

import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import { genDiff, genDiffFromLines, restoreEndings } from "../edit-diff.js";
import { resolveEffectiveEolFromCounts } from "../eol-config.js";
import { abortIf, assertNever, splitLines } from "../utils.js";
import { loadHashStore } from "../hash-store.js";
import { inStoreScope } from "../store-lifecycle.js";
import { snapshotHashFor, upsertSnapshotFor } from "../snapshot-store";
import { resEdit, type HEdit } from "../hashline/resolve.js";
import { parseText } from "../hashline/parse.js";
import { resolveSpanMode } from "../span-mode-config.js";
import { DomainError, buildTextRefHint, formatWarning } from "../domain-errors.js";
import { findForeignServedSpan } from "../served-session/anchor-line-map.js";
import { createSessionHandle } from "../served-session/session.js";
import { clearNoopLoop } from "../noop-guard.js";
import { refusalTally } from "../served-session/refusal-tally.js";
import { saveUndo } from "../edit-undo.js";
import { saveCutIntent, dropCutIntent } from "../undo-store.js";
import { repairCutIntents } from "../cut-repair.js";
import { withSortedMutationQueues } from "../mutation-queue.js";
import { resolveTarget, writeAtomic, readBytes } from "../fs-write.js";
import { toCwd } from "../paths.js";
import type { NormalizedEditItem, NormalizedEditRequest } from "../payload-contract.js";
import { buildBatchResult, toSection } from "../edit-response.js";
import { throwBatchRejection } from "./batch-rejection.js";
import { DEFERRED_STORE_SYNC_WARNING } from "../constants.js";
import type { ForeignCutRecord, ParsedItem, PipelineOptions, ProcessedEditFile } from "./types.js";
import { loadEditFile, requireSessionKey } from "./edit-source.js";
import { TurnFileState } from "./turn-state.js";
import { assertBatchSpansDisjoint } from "./batch-span-gate.js";
import { finalizeMutation } from "./finalize.js";
import { foreignRefFileOf, materializeForeignReferences } from "./foreign-prepass.js";
import { runMutateLoop } from "./mutate-loop.js";

export type { PipelineOptions, ProcessedEditFile };

/**
 * Direct/untyped engine callers can bypass wire admission. A normalized reference payload never
 * carries `mode` on its span (the type omits it), so reject a stray key before any phase runs.
 */
function assertNoStraySpanMode(request: NormalizedEditRequest): void {
  for (let index = 0; index < request.edits.length; index++) {
    const payload = request.edits[index]!.payload;
    if (payload.kind !== "reference") continue;
    if ("mode" in payload.span) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Edit request edits[${index}] reference "span" must not carry "mode"; reference mode belongs only on payload.mode. Nothing was written.`,
      });
    }
  }
}
/**
 * Parse aggregates like the span gate: one malformed item must not mask another, so the model fixes every
 * malformed item in one resubmission. Parsing is pure, so atomicity is trivial here.
 *
 * The empty-`literal` guard lives at this seam because `execute()` never runs `assertReq`: a directly
 * constructed `{ kind: "literal", text: "" }` would otherwise delete the span and report success.
 * A reference item carries its mode only on `payload.mode`; `payload.span` has no `mode` by type.
 * `assertReq` rejects a stray nested `span.mode` at the wire boundary, and `applyUnscoped` /
 * `runMutations` re-check direct engine callers before any phase runs.
 */
async function parseEdits(
  items: (NormalizedEditItem | null)[],
  materializedReferenceIndices: ReadonlySet<number>,
): Promise<{ parsed: (ParsedItem | null)[]; failures: { error: Error; index: number }[] }> {
  const parsed: (ParsedItem | null)[] = [];
  const failures: { error: Error; index: number }[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item === null || item === undefined) {
      parsed.push(null);
      continue;
    }
    try {
      const payload = item.payload;
      let text: string;
      let source: { anchor_from: string; anchor_to: string; retire: boolean } | undefined;
      switch (payload.kind) {
        case "literal":
          if (payload.text === "") {
            throw new DomainError("E_INTERNAL_INVARIANT", {
              message:
                `Edit request edits[${index}] "text" must carry at least one line; ` +
                `"text": "" is the deletion payload. Nothing was written.`,
            });
          }
          text = payload.text;
          break;
        case "reference":
          source = {
            anchor_from: payload.span.anchor_from,
            anchor_to: payload.span.anchor_to,
            retire: payload.mode === "cut",
          };
          text = "";
          break;
        case "empty":
          if (item.at !== "in-place") {
            parsed.push({ noopInsert: true });
            continue;
          }
          text = "";
          break;
        default:
          assertNever(payload);
      }
      const edit = resEdit({
        anchor_from: item.target.anchor_from,
        anchor_to: item.target.anchor_to,
        text,
        ...(item.at !== "in-place" ? { placement: item.at } : {}),
        ...(source ? { source } : {}),
      });
      if (item.payload.kind === "reference" || materializedReferenceIndices.has(index)) {
        edit.suppressPlacementHint = true;
      }
      parsed.push({ edit });
    } catch (error) {
      failures.push({ error: error instanceof Error ? error : new Error(String(error)), index });
      parsed.push(null);
      continue;
    }
  }
  return { parsed, failures };
}

/**
 * The pre-admission merge above refuses every null hole, so a null reaching here needs a new
 * null producer in the stages above: surface it through the registry's invariant failure naming
 * the stage rather than casting it away. Unreachable while the merge check holds.
 */
function requireMerged<T>(list: (T | null)[], stage: string): T[] {
  const intact: T[] = [];
  for (const entry of list) {
    if (entry === null) {
      throw new DomainError("E_INTERNAL_INVARIANT", {
        message: `batch ${stage} left a null hole after the pre-admission union. Nothing was written.`,
      });
    }
    intact.push(entry);
  }
  return intact;
}

async function runMutations(
  request: NormalizedEditRequest,
  cwd: string,
  options?: PipelineOptions,
): Promise<ProcessedEditFile> {
  assertNoStraySpanMode(request);
  const path = request.file;
  const mode = request.mode ?? "general";
  const spanMode = resolveSpanMode(cwd);
  const hashStore = options?.store ?? (await loadHashStore());
  const sessionKey = requireSessionKey(options?.sessionKey);
  const materialization = await materializeForeignReferences(request.edits, {
    cwd,
    file: path,
    store: hashStore,
    sessionKey,
  });
  abortIf(options?.signal);
  const isPreview = options?.noPersist === true;

  const {
    normalized: originalNormalized,
    lines: originalLines,
    bom,
    originalEnding,
    fileHashes: originalHashes,
    hadUtf8DecodeErrors,
    absolutePath,
    served,
    blockedHashes,
    canonDigests,
    endingCounts,
    retiredHashes: [...loadedRetiredHashes],
    snapshotHash: loadedSnapshotHash,
    snapshotView: loadedSnapshotView,
    canonHashes: loadedCanonHashes,
    rawHashes: loadedRawHashes,
    lineIds: loadedLineIds,
  } = await loadEditFile({
    path,
    cwd,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    ...(options?.accessMode !== undefined ? { accessMode: options.accessMode } : {}),
    sessionKey,
    store: hashStore,
    ...(options?.noPersist !== undefined ? { noPersist: options.noPersist } : {}),
  });

  const effectiveEnding = resolveEffectiveEolFromCounts(endingCounts, cwd);
  // Ref: docs/reference/error-and-warning-contract.md
  if (hadUtf8DecodeErrors) {
    throw new DomainError("E_LOSSY_TEXT", { path });
  }
  const turn = new TurnFileState({
    store: hashStore,
    sessionKey,
    absolutePath,
    content: originalNormalized,
    lines: originalLines,
    anchors: originalHashes,
    served,
    canonDigests,
    blockedHashes,
    retiredHashes: loadedRetiredHashes,
    isPreview,
    ...(loadedSnapshotHash !== undefined ? { snapshotHash: loadedSnapshotHash } : {}),
    ...(loadedSnapshotView !== undefined ? { snapshotView: loadedSnapshotView } : {}),
    ...(loadedCanonHashes !== undefined ? { canonHashes: loadedCanonHashes } : {}),
    ...(loadedRawHashes !== undefined ? { rawHashes: loadedRawHashes } : {}),
    ...(loadedLineIds !== undefined ? { lineIds: loadedLineIds } : {}),
  });

  const { parsed: rawParsed, failures: parseFailures } = await parseEdits(
    materialization.items,
    materialization.materializedReferenceIndices,
  );

  const gateEntries: { edit: HEdit; itemIndex: number }[] = [];
  for (let itemIndex = 0; itemIndex < rawParsed.length; itemIndex++) {
    const one = rawParsed[itemIndex]!;
    if (one !== null && "edit" in one) gateEntries.push({ edit: one.edit, itemIndex });
  }

  const hasPreFailures = materialization.failures.length > 0 || parseFailures.length > 0;
  const gateFailures =
    gateEntries.length > 1 || (hasPreFailures && gateEntries.length > 0)
      ? await assertBatchSpansDisjoint(gateEntries, {
          served,
          identity: turn.leaseSpanSource(),
          spanMode,
          path,
          originalHashes,
          originalNormalized,
          lineTable: turn.lineTable,
          servedEvidence: turn.servedEvidence,
        })
      : [];
  const earlyFailures = [...materialization.failures, ...parseFailures, ...gateFailures].sort(
    (a, b) => a.index - b.index,
  );
  if (earlyFailures.length > 0) {
    return throwBatchRejection({
      failures: earlyFailures,
      total: request.edits.length,
      path,
      record: {
        sessionKey,
        absolutePath,
        isPreview,
        lineCount: originalHashes.length,
        contentHash: isPreview ? undefined : turn.lineTable.snapshotHash(),
      },
    });
  }
  const items = requireMerged(materialization.items, "materialization");
  const parsed = requireMerged(rawParsed, "parse");

  const state = await runMutateLoop({
    path,
    absolutePath,
    items,
    parsed,
    originalNormalized,
    originalLines,
    originalHashes,
    served,
    sessionKey,
    store: hashStore,
    retiredHashes: [...loadedRetiredHashes],
    mode,
    spanMode,
    isPreview,
    turn,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (!isPreview && state.appliedCount > 0) {
    for (let index = 0; index < request.edits.length; index++) {
      if (!state.appliedIndices.has(index)) continue;
      const item = request.edits[index]!;
      if (item.payload.kind !== "literal") continue;
      const textLines = parseText(item.payload.text);
      if (textLines.length < 2) continue;
      const match = findForeignServedSpan(sessionKey, absolutePath, textLines);
      if (match === undefined) continue;
      const rel = relative(cwd, match.path);
      state.warnings.push(
        buildTextRefHint({
          file: rel !== "" && !rel.startsWith("..") ? rel : match.path,
          lineCount: match.lineCount,
          anchorFrom: match.anchorFrom,
          anchorTo: match.anchorTo,
        }),
      );
      break;
    }
  }

  return finalizeMutation({
    state,
    path,
    absolutePath,
    originalNormalized,
    originalLines,
    originalHashes,
    bom,
    originalEnding,
    effectiveEnding,
    endingCounts,
    served,
    isPreview,
    sessionKey,
    store: hashStore,
    foreignCuts: materialization.cuts,
    spanMode,
    turn,
  });
}

export function previewEdits(
  request: NormalizedEditRequest,
  cwd: string,
  options?: Omit<PipelineOptions, "noPersist">,
): ReturnType<typeof previewEditsUnscoped> {
  return inStoreScope(() => previewEditsUnscoped(request, cwd, options));
}

async function previewEditsUnscoped(
  request: NormalizedEditRequest,
  cwd: string,
  options?: Omit<PipelineOptions, "noPersist">,
) {
  return runMutations(request, cwd, { ...options, noPersist: true });
}

/**
 * The one projection of a file's change (#326): the commit helper and both `apply` sites read their
 * rendered rows here, so no response re-projects a file the pipeline already rendered. Context 1 is
 * the applied-diff fold every apply result has used; the pre-batch served mirror goes in so a removal
 * the caller never saw keeps its blank gutter, which the retired fallback omitted.
 */
function renderedDiffFor(file: ProcessedEditFile, dryRun = false): ReturnType<typeof genDiff> {
  // Ref: docs/adr/0018-mutation-pipeline-phase-ordering-is-the-atomicity-contract.md — caller-held lines feed the zero-split core directly; files without them keep the content-string wrapper.
  if (file.originalLines !== undefined && file.resultLineTable !== undefined) {
    return genDiffFromLines({
      oldContent: file.originalNormalized,
      newContent: file.result,
      oldLines: file.originalLines,
      newLines: file.resultLineTable.lines,
      contextLines: 1,
      newContentHashes: file.resultHashes,
      oldContentHashes: file.originalHashes,
      filePath: undefined,
      served: file.served,
      dryRun,
    });
  }
  return genDiff(
    file.originalNormalized,
    file.result,
    1,
    file.resultHashes,
    file.originalHashes,
    undefined,
    file.served,
    dryRun,
  );
}

/**
 * The post-write commit for ONE file whose bytes are already on disk: the refusal/noop-loop
 * tally clears, the legacy retire mirror, and the authoritative snapshot/lineage/lease/served-
 * mirror transaction. Shared verbatim by the single-file path and `runCutTransaction` — one
 * materialization owner for every committed file. Returns the diff info for the batch section.
 * Only bytes on disk retire the tally and the leases: a rejected batch, `E_UNDO_UNAVAILABLE` or a
 * `writeAtomic` rollback never reaches this site, so its counters and leases survive the resubmission.
 * The served mirror's truncation shape reproduces `recordDiff`'s plan (`planServeRecording`) exactly.
 */
async function finishCommittedFile(
  file: ProcessedEditFile,
  options: PipelineOptions | undefined,
  sessionKey: string,
): Promise<ReturnType<typeof genDiff>> {
  refusalTally.clear(sessionKey, file.absolutePath);
  clearNoopLoop(sessionKey, file.absolutePath);

  if (file.removedHashes.size > 0) {
    try {
      const legacyHandle =
        options?.store === undefined
          ? createSessionHandle(sessionKey, file.absolutePath)
          : createSessionHandle(sessionKey, file.absolutePath, options.store);
      await legacyHandle.retire(file.removedHashes);
    } catch (error) {
      reportDiagnostic(
        "mutation-engine",
        "Failed to retire legacy blocked hashes after write:",
        error,
      );
      file.warnings.push(DEFERRED_STORE_SYNC_WARNING);
    }
  }
  const resultLineCount =
    file.result === "" ? 0 : (file.resultLineTable?.lines.length ?? splitLines(file.result).length);
  const diffInfo = renderedDiffFor(file);
  if (diffInfo.unservedRemovedLines.length > 0) {
    file.warnings.push(
      formatWarning("W_UNSERVED_INTERIOR", {
        unservedLines: diffInfo.unservedRemovedLines,
        replacedLineCount: diffInfo.removedLineCount,
      }),
    );
  }
  try {
    // Ref: docs/.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md
    const resultTable = file.resultLineTable;
    await upsertSnapshotFor(
      {
        path: file.absolutePath,
        snapshotHash: resultTable?.snapshotHash() ?? snapshotHashFor(file.result),
        lineCount: resultTable?.lines.length ?? splitLines(file.result).length,
        hashes: file.resultHashes,
        content: file.result,
        lineIds: file.resultLineIds,
        ...(resultTable !== undefined ? { lineTable: resultTable } : {}),
        ...(file.snapshotView !== undefined ? { snapshotView: file.snapshotView } : {}),
      },
      {
        retireLeases: true,
        // Ref: https://github.com/Rianico/pi-better-edit/issues/395 — lease the served diff rows and drift-notice rows; remaining active leases are re-stamped in one UPDATE, and the served mirror stays dense.
        leases: {
          sessionKey,
          rows: [...diffInfo.servedRows, ...file.driftServedRows],
          refreshRemaining: true,
        },
        servedMirror: {
          sessionKey,
          denseHashes: file.resultHashes,
          shape: {
            lineCount: resultLineCount,
            clearFrom: diffInfo.firstChangedLine !== undefined ? diffInfo.firstChangedLine - 1 : 0,
          },
        },
      },
    );
  } catch (error) {
    reportDiagnostic(
      "mutation-engine",
      "Failed to commit post-write snapshot materialization:",
      error,
    );
    file.warnings.push(DEFERRED_STORE_SYNC_WARNING);
  }
  return diffInfo;
}

/**
 * The foreign-source cut as one correlated multi-file transaction (`docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md`);
 * NO filesystem atomicity is claimed: `writeAtomic` is per-path, so two files mean two renames with a real crash window between them.
 * ORDERED COMMIT: the target insert is durable BEFORE the destructive source retirement, so a crash between the renames leaves
 * duplication — recoverable — where the inverse ordering would lose the span. DURABLE INTENT: the `cut_intent` row and the
 * transaction-tagged undo rows land before the first rename, so a half-applied call is detectable. REPAIR: `repairCutIntents`
 * (src/cut-repair.ts, run on every live apply) resolves an orphaned intent to complete-the-cut or restore-both from the stored
 * pre/post bytes. A source's retirement reuses the ordinary deletion-edit shape, so it loads, lease-verifies and span-gates like any
 * edit; the raw pre-images are captured before the first rename, so the undo rows and a ROLLBACK write those same bytes, never the
 * canonical fold; and a stale intent row left after a full commit resolves to all-committed and drops itself.
 */
async function runCutTransaction(
  file: ProcessedEditFile,
  cwd: string,
  options: PipelineOptions | undefined,
  sessionKey: string,
) {
  const groups = new Map<string, ForeignCutRecord[]>();
  for (const cut of file.foreignCuts) {
    const list = groups.get(cut.absolutePath);
    if (list) list.push(cut);
    else groups.set(cut.absolutePath, [cut]);
  }
  const sourcePlans: ProcessedEditFile[] = [];
  for (const absolutePath of [...groups.keys()].sort()) {
    const cuts = groups.get(absolutePath)!;
    const req: NormalizedEditRequest = {
      file: cuts[0]!.refFile,
      edits: cuts.map((cut) => ({
        target: { anchor_from: cut.spanFrom, anchor_to: cut.spanTo },
        at: "in-place" as const,
        payload: { kind: "empty" as const },
      })),
    };
    sourcePlans.push(
      await runMutations(req, cwd, {
        ...options,
        sessionKey,
        accessMode: options?.accessMode ?? constants.R_OK | constants.W_OK,
      }),
    );
  }

  const plans = [file, ...sourcePlans];
  const txnId = randomUUID();

  const rawPreBytes = new Map<string, Buffer>();
  for (const plan of plans) {
    rawPreBytes.set(plan.absolutePath, await readBytes(plan.absolutePath));
  }
  const saved: { restore: () => Promise<void> }[] = [];
  for (const plan of plans) {
    const undo = await saveUndo(
      plan.absolutePath,
      {
        content: plan.originalNormalized,
        bom: plan.bom,
        originalEnding: plan.originalEnding,
        effectiveEnding: plan.effectiveEnding,
        hashes: plan.originalHashes,
        resultContent: plan.result,
        transactionId: txnId,
        rawPre: rawPreBytes.get(plan.absolutePath)!.toString("utf-8"),
      },
      sessionKey,
    );
    if (!undo.persisted) {
      for (const prior of saved) await prior.restore();
      throw new DomainError("E_UNDO_UNAVAILABLE", { path: plan.path });
    }
    saved.push(undo);
  }
  try {
    await saveCutIntent(txnId, file.absolutePath);
  } catch (error) {
    for (const prior of saved) await prior.restore();
    throw error;
  }

  const written: ProcessedEditFile[] = [];
  try {
    if (options?.onBeforeFirstCutWrite) {
      await options.onBeforeFirstCutWrite();
    }
    abortIf(options?.signal);
    await writeAtomic(
      file.absolutePath,
      file.bom + restoreEndings(file.result, file.effectiveEnding),
    );
    if (file.eolRewriteWarning !== undefined) file.warnings.push(file.eolRewriteWarning);
    written.push(file);
    for (const plan of sourcePlans) {
      if (options?.onCutBetweenWrites) {
        await options.onCutBetweenWrites(written[written.length - 1]!.absolutePath);
      }
      abortIf(options?.signal);
      await writeAtomic(
        plan.absolutePath,
        plan.bom + restoreEndings(plan.result, plan.effectiveEnding),
      );
      if (plan.eolRewriteWarning !== undefined) plan.warnings.push(plan.eolRewriteWarning);
      written.push(plan);
    }
  } catch (error) {
    let rolledBack = true;
    for (const plan of written) {
      try {
        await writeAtomic(plan.absolutePath, rawPreBytes.get(plan.absolutePath)!);
      } catch (rollbackError) {
        rolledBack = false;
        reportDiagnostic(
          "mutation-engine",
          "Failed to roll back a cut-transaction file:",
          rollbackError,
        );
      }
    }
    if (rolledBack) {
      for (const prior of saved) await prior.restore();
      try {
        await dropCutIntent(txnId);
      } catch (dropError) {
        reportDiagnostic(
          "mutation-engine",
          "Failed to drop the cut intent after rollback:",
          dropError,
        );
      }
    }
    // Ref: docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md
    throw error;
  }

  try {
    await dropCutIntent(txnId);
  } catch (error) {
    reportDiagnostic("mutation-engine", "Failed to clear the cut intent after commit:", error);
  }

  const sections = [];
  for (const plan of plans) {
    sections.push(toSection(plan, await finishCommittedFile(plan, options, sessionKey)));
  }
  const toolResult = buildBatchResult(sections);
  const drift = plans
    .map((p) => p.driftNotice)
    .filter((d): d is string => d !== undefined)
    .join("\n\n");
  return {
    result: file.result,
    diff: toolResult.details.diff ?? "",
    drift: drift === "" ? undefined : drift,
    metrics: toolResult.details.metrics,
    raw: file,
    toolResult,
  };
}

type ApplyOutcome = {
  result: string;
  diff: string;
  drift: string | undefined;
  metrics: ReturnType<typeof buildBatchResult>["details"]["metrics"];
  raw: ProcessedEditFile;
  toolResult: ReturnType<typeof buildBatchResult>;
};

export function apply(
  request: NormalizedEditRequest,
  cwd: string,
  options?: PipelineOptions,
): Promise<ApplyOutcome> {
  return inStoreScope(() => applyUnscoped(request, cwd, options));
}

/**
 * Repair runs first: a previous run that crashed inside a cut's two-rename window left a durable intent, and
 * it must be resolved before this call layers undo rows and leases over that state. A cut transaction
 * serializes EVERY file it will rename for the whole plan+commit, and the queues are taken in sorted order so
 * two calls with swapped target/source cannot deadlock; copy items never widen the lock set, because a copy's
 * foreign file stays read-only.
 *
 * A dry run takes the preview branch and must serve nothing, so the flag is derived from BOTH the
 * request and the options and then forwarded explicitly: `options` alone would drop a request-derived
 * `dry_run`, and the diff renderer cannot tell the hypothetical run apart from a plain preview.
 */
async function applyUnscoped(
  request: NormalizedEditRequest,
  cwd: string,
  options?: PipelineOptions,
): Promise<ApplyOutcome> {
  assertNoStraySpanMode(request);
  const isDryRun = request.dry_run === true || options?.dryRun === true;
  const isPreview = options?.noPersist === true || isDryRun;
  if (isPreview) {
    const file = await runMutations(request, cwd, {
      ...options,
      noPersist: true,
      ...(isDryRun ? { dryRun: true } : {}),
    });
    const toolResult = buildBatchResult(
      [toSection(file, renderedDiffFor(file, isDryRun))],
      isDryRun,
    );
    const diff = toolResult.details.diff ?? "";
    return {
      result: file.result,
      diff,
      drift: file.driftNotice,
      metrics: toolResult.details.metrics,
      raw: file,
      toolResult,
    };
  }

  await repairCutIntents(options?.store);

  const path = request.file;
  const absolutePath = toCwd(path, cwd);
  const mutationTargetPath = await resolveTarget(absolutePath);
  const sessionKey = requireSessionKey(options?.sessionKey);

  const cutSourcePaths: string[] = [];
  for (const item of request.edits) {
    if (item.payload.kind !== "reference" || item.payload.mode !== "cut") continue;
    const refFile = await foreignRefFileOf(item, { cwd, file: path });
    if (refFile === undefined) continue;
    cutSourcePaths.push(await resolveTarget(toCwd(refFile, cwd)));
  }

  return withSortedMutationQueues([mutationTargetPath, ...cutSourcePaths], async () => {
    abortIf(options?.signal);

    const file = await runMutations(request, cwd, {
      ...options,
      sessionKey,
      accessMode: options?.accessMode ?? constants.R_OK | constants.W_OK,
    });

    if (file.appliedCount === 0) {
      const toolResult = buildBatchResult([toSection(file, renderedDiffFor(file))]);
      return {
        result: file.result,
        diff: "",
        drift: file.driftNotice,
        metrics: toolResult.details.metrics,
        raw: file,
        toolResult,
      };
    }

    abortIf(options?.signal);

    if (file.foreignCuts.length > 0) {
      return await runCutTransaction(file, cwd, options, sessionKey);
    }

    const undo = await saveUndo(
      mutationTargetPath,
      {
        content: file.originalNormalized,
        bom: file.bom,
        originalEnding: file.originalEnding,
        effectiveEnding: file.effectiveEnding,
        preImageMixed: file.preImageMixed,
        hashes: file.originalHashes,
        resultContent: file.result,
      },
      sessionKey,
    );
    if (!undo.persisted) {
      throw new DomainError("E_UNDO_UNAVAILABLE", { path });
    }
    try {
      abortIf(options?.signal);
      await writeAtomic(
        file.absolutePath,
        file.bom + restoreEndings(file.result, file.effectiveEnding),
      );
      if (file.eolRewriteWarning !== undefined) file.warnings.push(file.eolRewriteWarning);
    } catch (error) {
      await undo.restore();
      throw error;
    }
    const diffInfo = await finishCommittedFile(file, options, sessionKey);

    const toolResult = buildBatchResult([toSection(file, diffInfo)]);
    return {
      result: file.result,
      diff: toolResult.details.diff ?? "",
      drift: file.driftNotice,
      metrics: toolResult.details.metrics,
      raw: file,
      toolResult,
    };
  });
}

export async function execEdits(
  request: NormalizedEditRequest,
  cwd: string,
  options?: PipelineOptions,
): Promise<ProcessedEditFile> {
  return runMutations(request, cwd, options);
}
