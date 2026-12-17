/**
 * SAFETY: Mutate-loop owner — `applyOneEdit` and the batch loop's per-item reject,
 * noop and applied handling, with the batch's in-flight identity, blocked-hash and
 * warning state. Serves the Mutate loop phase of the mutation pipeline; the loop
 * never writes a file (the final `persist: false` keeps S_final in memory).
 */

import { reportDiagnostic } from "../diagnostics.js";
import { DomainError, formatWarning, UNVERIFIED_HEADLINE } from "../domain-errors.js";
import type { HashStore } from "../hash-store.js";
import { applyEdit } from "../hashline/apply.js";
import { HASH_LEN } from "../hashline/alphabet.js";
import { defaultHashIdentity, hashToIndex } from "../hashline/hash-identity.js";
import { type HEdit, type NEdit } from "../hashline/resolve.js";
import { runNoopPolicy } from "../noop-guard.js";
import type { DesiredContent, NormalizedEditItem } from "../payload-contract.js";
import { buildNeverServedEditHint, type ResolvedRange } from "../served-session/serve-render.js";
import { createSessionHandle } from "../served-session/session.js";
import { snapshotHashFor } from "../snapshot-store";
import type { SpanMode } from "../span-mode-config.js";
import { abortIf, assertNever, splitLines } from "../utils.js";
import { spliceWorkingBufferIds, workingBufferIds } from "./batch-span-gate.js";
import { throwBatchRejection } from "./batch-rejection.js";
import { leaseSpanSource } from "./edit-source.js";
import type { ParsedItem } from "./types.js";

export interface MutateLoopInput {
  path: string;
  absolutePath: string;
  items: NormalizedEditItem[];
  parsed: readonly ParsedItem[];
  originalNormalized: string;
  originalHashes: string[];
  served: (string | null)[];
  sessionKey: string;
  store: HashStore;
  retiredHashes: readonly string[];
  mode: "general" | "literal";
  spanMode: SpanMode;
  isPreview: boolean;
  signal?: AbortSignal;
}

export interface MutateLoopState {
  content: string;
  hashes: string[];
  lineIds: (number | null)[];
  warnings: string[];
  appliedCount: number;
  noopCount: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  literalDeclarations: number;
  union: { startLine: number; endLine: number; startHash: string; endHash: string };
  editedIntervals: ResolvedRange[];
  lastApplied:
    | {
        content: string;
        hashes: string[];
        removedHashes: Set<string>;
        /** The anchors finalize commits for `state.content`: the working-buffer hashes, or the blocked-removal variant derived once when a removed hash could shift a fresh allocation. */
        resultHashes: string[];
      }
    | undefined;
  blockedHashes: Set<string>;
  removedHashes: Set<string>;
}

/** A move's retired source joins the union whatever the placement; a copy retires nothing. */
function collectRemovedHashes(edit: HEdit, originalHashes: string[]): Set<string> {
  const removedHashes = new Set<string>();
  const addSpan = (startHash: string, endHash: string): void => {
    const startLine = originalHashes.indexOf(startHash);
    const endLine = originalHashes.indexOf(endHash);
    if (startLine >= 0 && endLine >= 0) {
      for (let i = Math.min(startLine, endLine); i <= Math.max(startLine, endLine); i++) {
        removedHashes.add(originalHashes[i]!);
      }
    }
  };
  if (edit.placement !== "before" && edit.placement !== "after") {
    addSpan(edit.hash_bounds[0].hash, edit.hash_bounds[1].hash);
  }
  if (edit.source?.retire) {
    addSpan(edit.source.bounds[0].hash, edit.source.bounds[1].hash);
  }
  return removedHashes;
}

// Ref: docs/spec/content-addressed-line-identity-mvcc.md — an edit's own removed hashes are already old-hash bits in the stable map, so only the probe hint can move; detect the rare collision where that changes a fresh anchor, so finalize can adopt the old pass's exact result.
function selfRemovedMayShiftAllocation(
  oldHashes: string[],
  removedHashes: ReadonlySet<string>,
  newLineCount: number,
): boolean {
  if (removedHashes.size === 0) return false;
  let survivorCount = 0;
  let survivorMax = -1;
  const seenRemoved = new Set<string>();
  for (const hash of oldHashes) {
    if (removedHashes.has(hash)) {
      seenRemoved.add(hash);
      continue;
    }
    survivorCount += 1;
    const index = hashToIndex(hash);
    if (index > survivorMax) survivorMax = index;
  }
  if (seenRemoved.size !== removedHashes.size) return true;
  if (newLineCount <= survivorCount) return false;
  let removedMax = -1;
  for (const hash of removedHashes) {
    const index = hashToIndex(hash);
    if (index > removedMax) removedMax = index;
  }
  return removedMax > survivorMax;
}

function countLineChanges(
  edit: HEdit,
  originalHashes: string[],
  isNoop: boolean,
): { totalAddedLines: number; totalRemovedLines: number } {
  if (isNoop) return { totalAddedLines: 0, totalRemovedLines: 0 };
  if (edit.placement === "before" || edit.placement === "after") {
    return { totalAddedLines: edit.content_lines.length, totalRemovedLines: 0 };
  }
  let totalRemovedLines = 0;
  const startLine = originalHashes.indexOf(edit.hash_bounds[0].hash);
  const endLine = originalHashes.indexOf(edit.hash_bounds[1].hash);
  if (startLine >= 0 && endLine >= 0) {
    totalRemovedLines = Math.abs(endLine - startLine) + 1;
  }
  return {
    totalAddedLines: isNoop ? 0 : edit.content_lines.length,
    totalRemovedLines,
  };
}

interface ApplyOneEditInput {
  content: string;
  hashes: string[];
  edit: HEdit;
  signal?: AbortSignal;
  served: (string | null)[];
  blockedHashes?: ReadonlySet<string>;
  canonDigests?: (string | null)[];
  sessionKey: string;
  absolutePath: string;
  store: HashStore;
  isPreview: boolean;
  mode?: "general" | "literal";
  spanMode: SpanMode;
  /**
   * The working buffer's own `line_id` map (spec §3.2.4 step 1), entry `i` naming line `i + 1`.
   * Present for a live batch: identity resolution reads it directly instead of re-deriving positions
   * by pairing the intermediate buffer against `S_latest`, which cannot tell two byte-identical lines
   * apart. Absent for preview, where no identity map is in flight.
   */
  currentIds?: (number | null)[];
  /**
   * Present once an earlier item of a live batch has changed the working buffer: maps a buffer line
   * to its pre-batch line (`undefined` for a line the batch created). A rejection's rows then come
   * from an uncommitted buffer and are not guaranteed current-file rows, so they are neither shown
   * nor recorded as served.
   */
  baselineLineOf?: (bufferLine: number) => number | undefined;
  onRejected: (error: DomainError) => Promise<never>;
}

type ApplyOneEditOutcome =
  | {
      kind: "applied";
      content: string;
      hashes: string[];
      removedHashes: Set<string>;
      range: ResolvedRange;
      firstChangedLine: number | undefined;
      lastChangedLine: number | undefined;
      anchorWarnings: string[] | undefined;
      literalBypass: boolean;
      neverServedCount: number;
      /** Span-ref move: the retired source span in pre-item coordinates. */
      sourceRange: ResolvedRange | undefined;
      /** Span-ref item: the mutated line regions the identity splice must apply. */
      mutationSpans: { startLine: number; endLine: number; inserted: number }[] | undefined;
      mutationStats: { addedLines: number; removedLines: number } | undefined;
    }
  | {
      kind: "noop";
      range: ResolvedRange;
      noopEdit: NEdit | undefined;
      anchorWarnings: string[] | undefined;
      literalBypass: boolean;
      neverServedCount: number;
    };

/**
 * Apply one edit to the working buffer. `filePath` and `absolutePath` carry the same canonical path,
 * because the hash re-read below and the write must agree. A rejection standing at buffer coordinates
 * is never recorded as served: those rows would patch the mirror at the wrong positions and refuse a
 * later standalone edit of a served span.
 */
async function applyOneEdit(input: ApplyOneEditInput): Promise<ApplyOneEditOutcome> {
  abortIf(input.signal);

  const identity = leaseSpanSource({
    store: input.store,
    sessionKey: input.sessionKey,
    absolutePath: input.absolutePath,
    content: input.content,
    ...(input.currentIds !== undefined ? { currentIds: input.currentIds } : {}),
  });

  let anchorResult: ReturnType<typeof applyEdit>;
  try {
    anchorResult = applyEdit(input.content, input.edit, input.signal, input.hashes, {
      filePath: input.absolutePath,
      absolutePath: input.absolutePath,
      sessionKey: input.sessionKey,
      served: input.served,
      ...(input.canonDigests !== undefined ? { canonDigests: input.canonDigests } : {}),
      identity,
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      spanMode: input.spanMode,
    });
  } catch (error) {
    if (error instanceof DomainError) {
      if (input.baselineLineOf !== undefined && error.servedRows.length > 0) {
        return input.onRejected(shiftedBufferRejection(error, input.baselineLineOf));
      }
      return input.onRejected(error);
    }
    throw error;
  }

  const anchorWarnings = anchorResult.warnings;
  const nextContent = anchorResult.content;
  const literalBypass = anchorResult.literalBypass === true;
  const neverServedCount = anchorResult.neverServedCount ?? 0;
  if (nextContent === input.content) {
    return {
      kind: "noop",
      range: anchorResult.range,
      noopEdit: anchorResult.noopEdit,
      anchorWarnings,
      literalBypass,
      neverServedCount,
    };
  }

  if (!input.hashes || input.hashes.length === 0)
    throw new DomainError("E_STALE_ANCHOR", {
      headline: `missing previous hashes for stable anchoring. Re-read the full file and copy fresh ${HASH_LEN}-char anchors (before │), then retry.`,
      cause: "never-served",
    });
  const removedHashes = collectRemovedHashes(input.edit, input.hashes);
  const nextHashes = await defaultHashIdentity.hashesFor(nextContent, {
    path: input.absolutePath,
    prior: { content: input.content, hashes: input.hashes, removedHashes },
    persist: false,
    ...(input.blockedHashes !== undefined ? { blockedHashes: input.blockedHashes } : {}),
  });
  return {
    kind: "applied",
    content: nextContent,
    hashes: nextHashes,
    removedHashes,
    range: anchorResult.range,
    firstChangedLine: anchorResult.firstChangedLine,
    lastChangedLine: anchorResult.lastChangedLine,
    anchorWarnings,
    literalBypass,
    neverServedCount,
    sourceRange: anchorResult.sourceRange,
    mutationSpans: anchorResult.mutationSpans,
    mutationStats: anchorResult.mutationStats,
  };
}

/**
 * A rejection raised inside a batch buffer that earlier items already changed, made served-or-absent
 * (the foreign-rejection rule): its rows come from a buffer this call has not committed as the
 * current on-disk state and are not guaranteed current-file rows, so they must not be shown as a
 * fresh read or recorded as served, and grant no lease. The rows are dropped and the headline says
 * so, stating which current-file lines an anchored read would serve (facts only, no retry
 * directive). Code and cause are preserved; the headline and first offending line are re-anchored
 * to current-file coordinates (a buffer line that has no baseline is omitted).
 * The row frame is per code: `E_STALE_RANGE`/`E_STALE_ANCHOR` producers name working-buffer coordinates,
 * while the `E_UNVERIFIED_RANGE` window already names current-file lines. No other row-carrying code
 * reaches here today; one that does keeps its rendering but is still never recorded by the caller.
 */
function shiftedBufferRejection(
  error: DomainError,
  baselineLineOf: (bufferLine: number) => number | undefined,
): DomainError {
  const rowsAreBufferCoordinates = error.code !== "E_UNVERIFIED_RANGE";
  const toCurrentLine = (line: number): number | undefined =>
    rowsAreBufferCoordinates ? baselineLineOf(line) : line;
  const lines = error.servedRows
    .map((row) => toCurrentLine(row.position + 1))
    .filter((line): line is number => line !== undefined);
  const read =
    lines.length > 0
      ? `An anchored read of current-file lines ${Math.min(...lines)}-${Math.max(...lines)} would serve that range.`
      : "None of these rows exist in the current file.";
  const firstOffendingLine =
    error.firstOffendingLine === undefined ? undefined : toCurrentLine(error.firstOffendingLine);
  const note =
    " An earlier item of this call had already changed the temporary batch buffer, so this " +
    "rejection's rows come from an uncommitted buffer and are not guaranteed current-file rows: " +
    `none are shown, none grant leases and none were recorded as served. ${read}`;
  const rest = {
    servedRows: [],
    servedBlock: "",
    ...(firstOffendingLine !== undefined ? { firstOffendingLine } : {}),
  };
  if (error.code === "E_STALE_RANGE") {
    const { headline, cause } = error.payload as DomainError<"E_STALE_RANGE">["payload"];
    return new DomainError("E_STALE_RANGE", {
      ...rest,
      cause,
      headline: `${relabelHeadline(headline, toCurrentLine)}${note}`,
    });
  }
  if (error.code === "E_UNVERIFIED_RANGE") {
    const { headline, cause } = error.payload as DomainError<"E_UNVERIFIED_RANGE">["payload"];
    return new DomainError("E_UNVERIFIED_RANGE", {
      ...rest,
      cause,
      headline: `${headline ?? UNVERIFIED_HEADLINE}${note}`,
    });
  }
  if (error.code === "E_STALE_ANCHOR") {
    const { headline, cause } = error.payload as DomainError<"E_STALE_ANCHOR">["payload"];
    return new DomainError("E_STALE_ANCHOR", {
      ...rest,
      cause,
      headline: `${relabelHeadline(headline, toCurrentLine)}${note}`,
    });
  }
  return error;
}

/**
 * Re-anchors a producer headline's working-buffer line numbers to the current-file lines they map
 * to. A headline built inside the changed buffer names buffer lines that no longer exist in the
 * current file; the rowless refusal must name current-file coordinates only. Only the `line N` and
 * `line N-M` forms the producers emit are rewritten; a line with no baseline keeps the original
 * text, and a range whose end has no baseline drops the end (never a buffer number).
 */
function relabelHeadline(
  headline: string,
  toCurrentLine: (bufferLine: number) => number | undefined,
): string {
  return headline.replace(/\bline (\d+)(?:-(\d+))?\b/g, (whole, start, end) => {
    const mappedStart = toCurrentLine(Number(start));
    if (mappedStart === undefined) return whole;
    if (end === undefined) return `line ${mappedStart}`;
    const mappedEnd = toCurrentLine(Number(end));
    return mappedEnd === undefined ? `line ${mappedStart}` : `line ${mappedStart}-${mappedEnd}`;
  });
}

/**
 * The one exhaustive view of the payload union for text consumers: the noop-loop tracker discriminates
 * its noop episodes with this, so a new union arm must add a case here or `assertNever` fails typecheck.
 * The `reference` arm renders as its span's anchors with the mode word, never a placeholder empty text —
 * the copied content is not known here, and collapsing every non-literal arm to "" would fuse distinct
 * noop episodes into one count.
 */
function replacementTextForPayload(payload: DesiredContent): string {
  switch (payload.kind) {
    case "literal":
      return payload.text;
    case "reference":
      return `span:${payload.span.anchor_from}..${payload.span.anchor_to}:${payload.mode === "cut" ? "move" : "copy"}`;
    case "empty":
      return "";
    default:
      return assertNever(payload);
  }
}

/**
 * The batch mutate loop. Its buffer is the preceding-delta rebase: each edit applies to the previous
 * edit's output (`p_buffer = s'_k + Δ_k`), which the disjoint baseline spans keep well-defined.
 * `batchBlockedHashes` starts from the store snapshot and grows with each applied item's removals, so
 * later items still observe earlier removals with no store write before `writeAtomic` (#117).
 * A move's retired source is an edited interval too, so the drift scan sees its negative delta and the
 * union covers the removed lines. A span-ref item splices its two regions in DESCENDING start order, so
 * each region's coordinates still name pre-item lines; it reports its own counts because
 * `countLineChanges` sees only the target span. The final `persist: false` keeps S_final in memory,
 * because persisting it there retired anchors a batch that wrote nothing still validly held.
 * The never-served soft hint is once per call (#146); a noop insert never contributes, because a noop writes nothing.
 */

export async function runMutateLoop(input: MutateLoopInput): Promise<MutateLoopState> {
  const {
    path,
    absolutePath,
    items,
    parsed,
    originalNormalized,
    originalHashes,
    served,
    sessionKey,
    store,
    retiredHashes,
    mode,
    spanMode,
    isPreview,
    signal,
  } = input;

  const warnings: string[] = [];
  let neverServedTotal = 0;
  const pushAppliedWarnings = (list: string[] | undefined, hintCount: number): void => {
    if (list) warnings.push(...list);
    neverServedTotal += hintCount;
  };
  const pushNoopWarnings = (list: string[] | undefined): void => {
    if (list) warnings.push(...list);
  };
  let currentContent = originalNormalized;
  let currentHashes = originalHashes;
  let currentIds: (number | null)[] = isPreview
    ? []
    : workingBufferIds(store, absolutePath, originalNormalized);
  const baselineLineById = new Map<number, number>();
  currentIds.forEach((id, i) => {
    if (id !== null) baselineLineById.set(id, i + 1);
  });
  const baselineLineOf = (bufferLine: number): number | undefined => {
    const id = currentIds[bufferLine - 1];
    return id === null || id === undefined ? undefined : baselineLineById.get(id);
  };
  let appliedCount = 0;
  let noopCount = 0;
  let totalAddedLines = 0;
  let totalRemovedLines = 0;
  let literalDeclarations = 0;
  let unionStartLine = Infinity;
  let unionEndLine = -Infinity;
  let unionStartHash = "";
  let unionEndHash = "";
  const editedIntervals: ResolvedRange[] = [];
  let lastApplied: { content: string; hashes: string[]; removedHashes: Set<string> } | undefined;
  let baseCanonDigests: (string | null)[] = [];
  try {
    baseCanonDigests = await createSessionHandle(
      sessionKey,
      absolutePath,
      store,
    ).loadCanonDigests();
  } catch (error) {
    reportDiagnostic("mutation-engine", "Failed to load served canon digests for batch:", error);
    baseCanonDigests = [];
  }
  const batchBlockedHashes = new Set<string>(retiredHashes);
  try {
    for (const hash of await createSessionHandle(
      sessionKey,
      absolutePath,
      store,
    ).loadBlockedHashes()) {
      batchBlockedHashes.add(hash);
    }
  } catch (error) {
    reportDiagnostic("mutation-engine", "Failed to load legacy blocked hashes for batch:", error);
  }
  const accumulatedRemoved = new Set<string>(retiredHashes);

  for (let index = 0; index < items.length; index++) {
    abortIf(signal);
    const item = items[index]!;
    const parsedItem = parsed[index]!;
    if ("noopInsert" in parsedItem) {
      noopCount += 1;
      warnings.push(
        formatWarning("W_NOOP_INSERT", {
          ref: `edit[${index}] (${path})`,
          removeFrom: item.target.anchor_from,
          removeTo: item.target.anchor_to,
        }),
      );
      continue;
    }
    const edit = parsedItem.edit;

    const outcome = await applyOneEdit({
      content: currentContent,
      hashes: currentHashes,
      edit,
      ...(signal !== undefined ? { signal } : {}),
      served,
      blockedHashes: batchBlockedHashes,
      canonDigests: baseCanonDigests,
      sessionKey,
      absolutePath,
      store,
      isPreview,
      mode,
      spanMode,
      ...(isPreview ? {} : { currentIds }),
      ...(!isPreview && currentContent !== originalNormalized ? { baselineLineOf } : {}),
      onRejected: (error) =>
        throwBatchRejection({
          failures: [{ error, index }],
          total: items.length,
          path,
          record: {
            sessionKey,
            absolutePath,
            isPreview,
            lineCount: currentHashes.length,
            contentHash: isPreview ? undefined : snapshotHashFor(currentContent),
          },
        }),
    });

    const range = outcome.range;
    const coveredRanges: ResolvedRange[] =
      outcome.kind === "applied" && outcome.sourceRange ? [range, outcome.sourceRange] : [range];
    editedIntervals.push(...coveredRanges);
    for (const covered of coveredRanges) {
      if (covered.startLine < unionStartLine) {
        unionStartLine = covered.startLine;
        unionStartHash = covered.startHash;
      }
      if (covered.endLine > unionEndLine) {
        unionEndLine = covered.endLine;
        unionEndHash = covered.endHash;
      }
    }

    if (outcome.kind === "noop") {
      noopCount += 1;
      if (outcome.literalBypass) literalDeclarations += 1;
      if (isPreview) {
        pushNoopWarnings(outcome.anchorWarnings);
        continue;
      }
      const decision = await runNoopPolicy({
        absolutePath,
        removeFrom: item.target.anchor_from,
        removeTo: item.target.anchor_to,
        replacementText: replacementTextForPayload(item.payload),
        ref: `edit[${index}] (${path})`,
        batch: items.length > 1,
        range,
        hashes: currentHashes,
        lines: splitLines(currentContent),
        sessionKey,
        ...(!isPreview && currentContent !== originalNormalized ? { baselineLineOf } : {}),
      });
      if (decision.action === "reject") {
        return throwBatchRejection({
          failures: [{ error: decision.error, index }],
          total: items.length,
          path,
          record: {
            sessionKey,
            absolutePath,
            isPreview,
            lineCount: currentHashes.length,
            contentHash: isPreview ? undefined : snapshotHashFor(currentContent),
          },
        });
      }
      if (decision.action === "warn") warnings.push(decision.notice);
      pushNoopWarnings(outcome.anchorWarnings);
      continue;
    }
    appliedCount += 1;
    if (outcome.literalBypass) literalDeclarations += 1;
    const stats = outcome.mutationStats;
    const { totalAddedLines: added, totalRemovedLines: removed } = stats
      ? { totalAddedLines: stats.addedLines, totalRemovedLines: stats.removedLines }
      : countLineChanges(edit, originalHashes, false);
    totalAddedLines += added;
    totalRemovedLines += removed;
    for (const hash of outcome.removedHashes) {
      batchBlockedHashes.add(hash);
      accumulatedRemoved.add(hash);
    }
    lastApplied = {
      content: currentContent,
      hashes: currentHashes,
      removedHashes: outcome.removedHashes,
    };
    currentContent = outcome.content;
    currentHashes = outcome.hashes;
    if (!isPreview) {
      if (outcome.mutationSpans) {
        for (const span of [...outcome.mutationSpans].sort((a, b) => b.startLine - a.startLine)) {
          currentIds = spliceWorkingBufferIds(
            currentIds,
            span.startLine,
            span.endLine,
            currentIds.length - (span.endLine - span.startLine + 1) + span.inserted,
          );
        }
      } else {
        currentIds = spliceWorkingBufferIds(
          currentIds,
          range.startLine,
          range.endLine,
          splitLines(outcome.content).length,
        );
      }
    }
    pushAppliedWarnings(outcome.anchorWarnings, outcome.neverServedCount);
  }

  let resultHashes = currentHashes;
  if (
    lastApplied &&
    selfRemovedMayShiftAllocation(
      lastApplied.hashes,
      lastApplied.removedHashes,
      currentHashes.length,
    )
  ) {
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md — the rare removed-hash probe-hint collision: derive the finalize-authoritative anchors once, with the batch's removals blocked exactly as finalize used to.
    resultHashes = await defaultHashIdentity.hashesFor(currentContent, {
      path: absolutePath,
      prior: lastApplied,
      persist: false,
      blockedHashes: batchBlockedHashes,
    });
  }

  if (neverServedTotal > 0) {
    warnings.push(buildNeverServedEditHint({ count: neverServedTotal }));
  }
  return {
    content: currentContent,
    hashes: currentHashes,
    lineIds: currentIds,
    warnings,
    appliedCount,
    noopCount,
    totalAddedLines,
    totalRemovedLines,
    literalDeclarations,
    union: {
      startLine: unionStartLine,
      endLine: unionEndLine,
      startHash: unionStartHash,
      endHash: unionEndHash,
    },
    editedIntervals,
    lastApplied: lastApplied === undefined ? undefined : { ...lastApplied, resultHashes },
    blockedHashes: batchBlockedHashes,
    removedHashes: accumulatedRemoved,
  };
}
