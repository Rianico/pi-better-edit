import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  readUndo,
  writeUndo,
  removeUndo,
  readUndoTransaction,
  saveCutIntent,
  dropCutIntent,
  clearUndoTransaction,
  type UndoRecord,
} from "./undo-store.js";
import { withSortedMutationQueues } from "./mutation-queue.js";
import {
  adoptPinnedSnapshotFor,
  anchorsForSnapshotHash,
  anchorsAndAnchorWordsForSnapshotHash,
  snapshotHashFor,
  snapshotIOFor,
  isCurrentRawAnchorGeneration,
  isCurrentSnapshotEpoch,
} from "./snapshot-store";
import { loadHashStore } from "./hash-store.js";
import { sessionKeyFor } from "./served-session/session.js";
import { scopedTool } from "./store-lifecycle.js";
import { readBytes, resolveTarget, writeAtomic } from "./fs-write.js";
import { toCwd } from "./paths.js";
import { DEFERRED_STORE_SYNC_WARNING } from "./constants.js";
import {
  toLF,
  stripBOM,
  genDiffFromLines,
  knownLineEnding,
  serializeWithEnding,
  type LineEnding,
} from "./edit-diff.js";
import { visLines, splitLines, errCode } from "./utils.js";
import { loadP, loadGuide } from "./prompts.js";
import { buildMetrics, type EditDetails } from "./edit-response.js";
import { DomainError, withPayloadSubject } from "./domain-errors.js";
import { ANCHOR_GENERATION } from "./hashline/canon-epoch.js";
import { lineHashes } from "./hashline/anchor-allocator.js";
import { endingName } from "./eol-config.js";
import { anchorWordOf } from "./snapshot-lineage.js";
import { changedRange } from "./hashline/apply.js";
import { reportDiagnostic } from "./diagnostics.js";

/**
 * Derives a row's anchors and persists the snapshot through the named store (arch-03).
 *
 * The store is passed in rather than resolved through the retired process-global IO, so the
 * restore write is visible at the call site and still lands where the default resolves.
 */
async function restoreHashes(content: string, path: string): Promise<string[]> {
  return lineHashes(content, path, undefined, snapshotIOFor(await loadHashStore()));
}

async function currentHashesFor(content: string, path: string): Promise<string[]> {
  try {
    return (
      (await anchorsForSnapshotHash(path, snapshotHashFor(content))) ??
      (await restoreHashes(content, path))
    );
  } catch (error) {
    reportDiagnostic("edit-undo", "Failed to load anchors for current hashes:", error);
    return restoreHashes(content, path);
  }
}

/**
 * SAFETY: anchors the edit added that the restore displaced (#455): current anchors absent from
 * the restored set, first-occurrence order, duplicates collapsed — the exact set the former
 * `curSet`/`restoredSet` filter produced, with one membership set instead of two.
 */
function displacedAnchorsOf(
  currentHashes: readonly string[],
  restoredHashes: readonly string[],
): string[] {
  const restored = new Set(restoredHashes);
  const displaced: string[] = [];
  const seen = new Set<string>();
  for (const hash of currentHashes) {
    if (restored.has(hash) || seen.has(hash)) continue;
    seen.add(hash);
    displaced.push(hash);
  }
  return displaced;
}

/**
 * SAFETY: `displacedAnchorsOf` against the restored side's packed anchor words (#455
 * round-2): identical output (current anchors absent from restored, first-occurrence
 * order, duplicates collapsed) with word membership instead of a full `Set<string>` of
 * the restored anchors. An anchor whose word cannot be packed counts as displaced, exactly
 * as the string-set version counts an unknown spelling as absent.
 */
function displacedAnchorsOfWords(
  currentHashes: readonly string[],
  restoredWords: ReadonlySet<number>,
): string[] {
  const displaced: string[] = [];
  const seen = new Set<string>();
  for (const hash of currentHashes) {
    const word = anchorWordOf(hash);
    if ((word !== null && restoredWords.has(word)) || seen.has(hash)) continue;
    seen.add(hash);
    displaced.push(hash);
  }
  return displaced;
}
export interface UndoEntry {
  content: string;
  bom: string;
  originalEnding: LineEnding;
  hashes: string[];
  resultContent: string;
  /**
   * The committed `file_snapshots.snapshot_hash` of `content` — the restored target pinned for
   * vacuum retention and adopted by the undo revert (spec §3.1.2, issue #82). Reused only on the
   * current snapshot epoch; a foreign-epoch pin is re-derived on restore (§7.2.9).
   */
  snapshotHash?: string | null;
  /**
   * (ticket-04b §4) Correlation id of a multi-file cut transaction; `null`/absent is an ordinary
   * single-file edit. Undo of a file whose row carries an id reverts EVERY file of the
   * transaction or fails closed with no partial revert.
   */
  transactionId?: string | null;
  /**
   * (04b-rem P2-2) The RAW pre-transaction text, captured by the cut transaction before its
   * first rename. A correlated revert writes these bytes back when present — a revert is not a
   * re-serialization — and the admission round-trip guard makes the write byte-identical by
   * construction. Absent/NULL on ordinary single-file rows: the canonical fold is restored.
   */
  rawPre?: string | null;
  /**
   * The terminator the edit actually wrote; absent on a pre-#313 row, where `originalEnding` is the
   * only EOL the row knows. The ordinary restore re-encodes `content` at this one.
   */
  effectiveEnding?: LineEnding;
  /** True when the pre-image bytes spelled two or more terminator kinds, so undo cannot rebuild it. */
  preImageMixed?: boolean;
  /** The anchor generation the stored hashes were derived under (0 = pre-generation). */
  anchorGeneration?: number | null;
}

export async function saveUndo(
  path: string,
  entry: UndoEntry,
  sessionKey: string,
): Promise<{ persisted: boolean; restore: () => Promise<void> }> {
  let previous: UndoRecord | undefined;
  try {
    previous = await readUndo(path, sessionKey);
    await writeUndo(
      path,
      {
        content: entry.content,
        bom: entry.bom,
        ending: entry.originalEnding,
        effectiveEnding: entry.effectiveEnding ?? entry.originalEnding,
        preImageMixed: entry.preImageMixed === true ? 1 : 0,
        hashes: entry.hashes,
        resultContent: entry.resultContent,
        snapshotHash: entry.snapshotHash ?? snapshotHashFor(entry.content),
        transactionId: entry.transactionId ?? null,
        rawPre: entry.rawPre ?? null,
        // Ref: docs/.archive_adrs/0031-file-scoped-anchors-residual-and-generation-discipline.md
        anchorGeneration: entry.anchorGeneration ?? ANCHOR_GENERATION,
      },
      sessionKey,
    );
  } catch (error) {
    reportDiagnostic("edit-undo", "Failed to persist undo entry:", error);
    return { persisted: false, restore: async () => undefined };
  }
  return {
    persisted: true,
    restore: async () => {
      try {
        if (previous) await writeUndo(path, previous, previous.sessionId ?? sessionKey);
        else await removeUndo(path, sessionKey);
      } catch (error) {
        reportDiagnostic("edit-undo", "Failed to restore previous undo entry:", error);
      }
    },
  };
}

export async function getUndo(path: string, sessionKey: string): Promise<UndoEntry | undefined> {
  try {
    const record = await readUndo(path, sessionKey);
    if (!record) return undefined;
    const originalEnding = knownLineEnding(record.ending);
    if (originalEnding === undefined) {
      await removeUndo(path, sessionKey);
      return undefined;
    }
    return {
      content: record.content,
      bom: record.bom,
      originalEnding,
      effectiveEnding: knownLineEnding(record.effectiveEnding) ?? originalEnding,
      preImageMixed: record.preImageMixed === 1,
      hashes: record.hashes,
      resultContent: record.resultContent,
      snapshotHash: record.snapshotHash ?? null,
      transactionId: record.transactionId ?? null,
      anchorGeneration: record.anchorGeneration ?? 0,
    };
  } catch (error) {
    reportDiagnostic("edit-undo", "Failed to load undo entry:", error);
    return undefined;
  }
}

export async function clearUndo(path: string, sessionKey: string): Promise<void> {
  try {
    await removeUndo(path, sessionKey);
  } catch (error) {
    reportDiagnostic("edit-undo", "Failed to clear undo entry:", error);
  }
}

/**
 * `content` is the pre bytes (`resultContent` the post), and the row keeps `bom` and `ending`
 * apart so a revert rebuilds bytes through the same fold as every other write.
 */
interface UndoMember {
  absolutePath: string;
  displayPath: string;
  content: string;
  bom: string;
  ending: LineEnding;
  /** The terminator this member's edit wrote; a pre-#313 row resolves to `ending`. */
  effectiveEnding: LineEnding;
  /** True when the member's pre-image bytes spelled two or more terminator kinds. */
  preImageMixed: boolean;
  hashes: string[];
  resultContent: string;
  snapshotHash: string | null;
  rawPre: string | null;
  /** The anchor generation the stored hashes were derived under (0 = pre-generation). */
  anchorGeneration: number;
}

function toMember(row: UndoRecord & { path: string }, displayPath: string): UndoMember | undefined {
  const ending = knownLineEnding(row.ending);
  if (ending === undefined) return undefined;
  return {
    absolutePath: row.path,
    displayPath,
    content: row.content,
    bom: row.bom,
    ending,
    effectiveEnding: knownLineEnding(row.effectiveEnding) ?? ending,
    preImageMixed: row.preImageMixed === 1,
    hashes: row.hashes,
    resultContent: row.resultContent,
    snapshotHash: row.snapshotHash ?? null,
    rawPre: row.rawPre ?? null,
    anchorGeneration: row.anchorGeneration ?? 0,
  };
}

type UndoToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details: EditDetails | Record<string, never>;
};

interface UndoRestorePlan {
  member: UndoMember;
  restoreBytes: Buffer;
  diff: string;
  addedByEdit: number;
  removedByEdit: number;
  restoredContentHash: string;
  restoredLineCount: number;
  restoredHashes: string[];
  displacedAnchors: string[];
  firstChangedLine?: number | undefined;
  lastChangedLine?: number | undefined;
}

/**
 * SAFETY: `UndoRestoreDurability` is the ONLY difference between the single-file and
 * correlated branches of `regEditUndo`; freshness, anchor loading, multiset counts,
 * diff/displaced, adoption, and details assembly all live in `restoreUndoMembers`.
 * SAFETY: error policy stays per-branch at the call sites — single propagates through
 * `withPayloadSubject`, correlated catches inline (`E_BAD_PAYLOAD` passthrough, else
 * `E_UNKNOWN`). Both are pinned by tests (`bad-payload-subject`, `edit.foreign-cut-undo`),
 * so the shared flow throws and never converts errors itself.
 */
interface UndoRestoreDurability {
  /** Correlated reverts write raw pre-image bytes (ADR-0019 §5); single-file undo re-encodes at the effective ending. */
  byteExact: boolean;
  /** Runs after every plan is built and freshness proven, before the first write. */
  beforeWrites: () => Promise<void>;
  /** Writes the restore bytes; returns a refusal result when the write protocol is defeated, else `undefined`. */
  writeRestored: (plans: UndoRestorePlan[]) => Promise<UndoToolResult | undefined>;
  /** Clears the undo record(s) once the writes land. */
  clearAfterWrites: () => Promise<void>;
}

/**
 * SAFETY: the one undo restore flow for single-file undo and correlated cut revert:
 * exact-byte freshness gate (ADR-0021), restored anchors, multiset counts, diff +
 * displaced anchors, pinned-snapshot adoption, details/metrics. Branches differ only
 * in `durability` and caller-side error policy (see `UndoRestoreDurability`).
 * SAFETY: `firstChangedLine`/`lastChangedLine` align on changed-range-wins, diff-range
 * fallback (the single-file branch's previous rule, now also in metrics). No undo test
 * pinned the correlated narrower rule; the fallback fires only when the changed range
 * is null while the diff still names a range.
 */
async function restoreUndoMembers(
  members: UndoMember[],
  requestedAbsolutePath: string,
  sessionKey: string,
  durability: UndoRestoreDurability,
): Promise<UndoToolResult> {
  const currents: { member: UndoMember; raw: string }[] = [];
  for (const member of members) {
    let bytes: Buffer | undefined;
    try {
      bytes = await readBytes(member.absolutePath);
    } catch (error) {
      if (errCode(error) !== "ENOENT") throw error;
    }
    if (bytes === undefined) {
      return {
        content: [
          {
            type: "text" as const,
            text: new DomainError("E_UNDO_STALE", {
              path: member.displayPath,
              reason: "deleted" as const,
            }).message,
          },
        ],
        isError: true,
        details: {},
      };
    }
    const expectedPost = serializeWithEnding(
      member.resultContent,
      member.bom,
      member.effectiveEnding,
    );
    if (expectedPost === undefined || !bytes.equals(Buffer.from(expectedPost, "utf-8"))) {
      return {
        content: [
          {
            type: "text" as const,
            text: new DomainError("E_UNDO_STALE", {
              path: member.displayPath,
              reason: "modified" as const,
            }).message,
          },
        ],
        isError: true,
        details: {},
      };
    }
    currents.push({ member, raw: bytes.toString("utf-8") });
  }

  const plans: UndoRestorePlan[] = [];
  for (const { member, raw } of currents) {
    const { text: currentStripped } = stripBOM(raw);
    const currentNormalized = toLF(currentStripped);
    const rawAnchorsReusable = isCurrentRawAnchorGeneration(member.anchorGeneration);
    const restoredContentHash = isCurrentSnapshotEpoch(member.snapshotHash)
      ? member.snapshotHash
      : snapshotHashFor(member.content);
    const restoredLineCount = splitLines(member.content).length;
    const currentHashes = await currentHashesFor(currentNormalized, member.absolutePath);
    let restoredHashes: string[];
    let restoredWords: Set<number> | undefined;
    try {
      const packed = await anchorsAndAnchorWordsForSnapshotHash(
        member.absolutePath,
        restoredContentHash,
      );
      if (packed !== undefined) {
        restoredHashes = packed.anchors;
        restoredWords = packed.words;
      } else {
        restoredHashes = rawAnchorsReusable
          ? member.hashes
          : await restoreHashes(member.content, member.absolutePath);
      }
    } catch (error) {
      reportDiagnostic("edit-undo", "Failed to load anchors for undo restore:", error);
      restoredHashes = rawAnchorsReusable
        ? member.hashes
        : await restoreHashes(member.content, member.absolutePath);
    }
    const remainingUndoCounts = new Map<string, number>();
    const restoredLines = visLines(member.content);
    const currentLines = visLines(currentNormalized);
    for (const line of restoredLines) {
      remainingUndoCounts.set(line, (remainingUndoCounts.get(line) ?? 0) + 1);
    }
    let linesAddedByEdit = 0;
    for (const line of currentLines) {
      const remaining = remainingUndoCounts.get(line) ?? 0;
      if (remaining > 0) remainingUndoCounts.set(line, remaining - 1);
      else linesAddedByEdit++;
    }
    let linesRemovedByEdit = 0;
    for (const remaining of remainingUndoCounts.values()) linesRemovedByEdit += remaining;
    const restoredRange = changedRange(currentNormalized, member.content);
    const undoDiffResult = genDiffFromLines({
      oldContent: currentNormalized,
      newContent: member.content,
      oldLines: currentLines,
      newLines: restoredLines,
      contextLines: 1,
      newContentHashes: restoredHashes,
      oldContentHashes: currentHashes,
    });
    const displacedAnchors =
      restoredWords !== undefined
        ? displacedAnchorsOfWords(currentHashes, restoredWords)
        : displacedAnchorsOf(currentHashes, restoredHashes);
    // SAFETY: member endings are narrowed to the known three at load (`knownLineEnding`), so serialization cannot refuse.
    const serialized = serializeWithEnding(
      member.content,
      member.bom,
      durability.byteExact ? member.ending : member.effectiveEnding,
    )!;
    const restoreBytes =
      durability.byteExact && member.rawPre !== null
        ? Buffer.from(member.rawPre, "utf-8")
        : Buffer.from(serialized, "utf-8");
    plans.push({
      member,
      restoreBytes,
      diff: undoDiffResult.diff,
      addedByEdit: linesAddedByEdit,
      removedByEdit: linesRemovedByEdit,
      restoredContentHash,
      restoredLineCount,
      restoredHashes,
      displacedAnchors,
      firstChangedLine: restoredRange?.firstChangedLine ?? undoDiffResult.firstChangedLine,
      lastChangedLine: restoredRange?.lastChangedLine ?? undoDiffResult.lastChangedLine,
    });
  }

  await durability.beforeWrites();
  const writeFailure = await durability.writeRestored(plans);
  if (writeFailure !== undefined) return writeFailure;

  const deferredSyncWarnings: string[] = [];
  for (const plan of plans) {
    const { member } = plan;
    try {
      await adoptPinnedSnapshotFor(
        {
          path: member.absolutePath,
          snapshotHash: plan.restoredContentHash,
          lineCount: plan.restoredLineCount,
          hashes: plan.restoredHashes,
          content: member.content,
        },
        {
          retireLeases: true,
          leases: { sessionKey, denseHashes: plan.restoredHashes },
          servedMirror: {
            sessionKey,
            denseHashes: plan.restoredHashes,
            shape: { lineCount: plan.restoredLineCount, clearFrom: 0 },
            retireAnchors: plan.displacedAnchors,
          },
        },
      );
    } catch (error) {
      reportDiagnostic("edit-undo", "Failed to commit the undo restore transaction:", error);
      deferredSyncWarnings.push(DEFERRED_STORE_SYNC_WARNING);
    }
  }

  await durability.clearAfterWrites();

  const requested = plans.find((p) => p.member.absolutePath === requestedAbsolutePath) ?? plans[0]!;
  const names = members.map((m) => m.displayPath).join(", ");
  const parts: string[] = [`Undone last edit on ${names}.`];
  for (const plan of plans) {
    if (plan.addedByEdit > 0 || plan.removedByEdit > 0) {
      parts.push(
        `Removed ${plan.addedByEdit} line(s) that were added and restored ${plan.removedByEdit} line(s) that were removed.`,
      );
    }
  }
  if (!durability.byteExact && requested.member.preImageMixed) {
    parts.push(
      `Restored at ${endingName(requested.member.effectiveEnding)}; the pre-edit mixture is not restored.`,
    );
  }
  const revertedNoun = durability.byteExact ? "Files" : "File";
  parts.push(
    deferredSyncWarnings.length > 0
      ? `${revertedNoun} reverted; store synchronization is deferred (see the warning below), so the diff rows are not anchored for follow-up edits until the next read.`
      : `${revertedNoun} reverted; diff rows carry fresh anchors for follow-up edits.`,
  );
  parts.push(...deferredSyncWarnings);

  const totalAdded = plans.reduce((sum, p) => sum + p.addedByEdit, 0);
  const totalRemoved = plans.reduce((sum, p) => sum + p.removedByEdit, 0);
  const details: EditDetails = {
    diff: durability.byteExact
      ? plans.map((p) => `--- ${p.member.displayPath} ---\n${p.diff}`).join("\n")
      : requested.diff,
    ...(requested.firstChangedLine !== undefined
      ? { firstChangedLine: requested.firstChangedLine }
      : {}),
    ...(requested.lastChangedLine !== undefined
      ? { lastChangedLine: requested.lastChangedLine }
      : {}),
    resultLineCount: visLines(requested.member.content).length,
    contentHash: requested.restoredContentHash,
    ...(deferredSyncWarnings.length > 0 ? { warnings: deferredSyncWarnings } : {}),
    metrics: buildMetrics({
      classification: "applied",
      editsAttempted: plans.length,
      noopEditsCount: 0,
      warningsCount: deferredSyncWarnings.length,
      ...(requested.firstChangedLine !== undefined
        ? { firstChangedLine: requested.firstChangedLine }
        : {}),
      ...(requested.lastChangedLine !== undefined
        ? { lastChangedLine: requested.lastChangedLine }
        : {}),
      addedLines: totalRemoved,
      removedLines: totalAdded,
    }),
  };
  return {
    content: [{ type: "text" as const, text: parts.join("\n") }],
    details,
  };
}

/**
 * (ticket-04b section 4, remediated by 04b-rem P2-1) Undo of one correlated cut transaction is a DURABLE TRANSACTION, mirroring the
 * forward cut: freshness of all members is validated FIRST by BYTES; a `revert`-direction intent record lands BEFORE the first write;
 * the undo rows are cleared ONCE after the last write; and a write that fails partway COMPLETES the revert over the remaining members
 * instead of escaping raw. A completion that is itself defeated refuses with the typed `E_UNDO_REVERT_FAILED` (MODEL audience, remedy
 * names the repair) and clears NOTHING — the intent plus the intact rows let the next run's `repairCutIntents` finish the revert. A
 * stale or deleted member fails the whole undo closed with `E_UNDO_STALE` naming THAT member, before the intent exists, and no undo row
 * is cleared: clearing one row of a correlated set would silently degrade a future undo into a partial revert. Reverts run under the
 * same sorted multi-path queues the cut transaction itself used.
 */
async function undoCorrelatedTransaction(
  txnId: string,
  requestedAbsolutePath: string,
  requestedDisplayPath: string,
  ctx: unknown,
  sessionKey: string,
) {
  const rows = await readUndoTransaction(txnId, sessionKey);
  const members: UndoMember[] = [];
  for (const row of rows) {
    const display = row.path === requestedAbsolutePath ? requestedDisplayPath : row.path;
    const member = toMember(row, display);
    if (!member) {
      return {
        content: [
          {
            type: "text" as const,
            text: new DomainError("E_UNDO_STALE", {
              path: row.path,
              reason: "modified" as const,
            }).message,
          },
        ],
        isError: true,
        details: {},
      };
    }
    members.push(member);
  }
  if (!members.some((m) => m.absolutePath === requestedAbsolutePath)) {
    return {
      content: [
        {
          type: "text" as const,
          text: `No undo history for ${requestedDisplayPath}. There is no previous edit to revert.`,
        },
      ],
      isError: true,
      details: {},
    };
  }

  return withSortedMutationQueues(
    members.map((m) => m.absolutePath),
    async () =>
      restoreUndoMembers(members, requestedAbsolutePath, sessionKey, {
        byteExact: true,
        beforeWrites: async () => {
          await saveCutIntent(txnId, requestedAbsolutePath, "revert");
          const undoCtx = ctx as { onBeforeUndoWrites?: () => void | Promise<void> };
          if (undoCtx?.onBeforeUndoWrites) await undoCtx.onBeforeUndoWrites();
        },
        writeRestored: async (plans) => {
          const reverted = new Set<string>();
          let defeated: UndoMember | undefined;
          for (const plan of plans) {
            try {
              await writeAtomic(plan.member.absolutePath, plan.restoreBytes);
              reverted.add(plan.member.absolutePath);
              const seam = (
                ctx as {
                  onUndoBetweenWrites?: (writtenAbsolutePath: string) => void | Promise<void>;
                }
              )?.onUndoBetweenWrites;
              if (seam) await seam(plan.member.absolutePath);
            } catch {
              for (const rest of plans) {
                if (reverted.has(rest.member.absolutePath)) continue;
                try {
                  await writeAtomic(rest.member.absolutePath, rest.restoreBytes);
                  reverted.add(rest.member.absolutePath);
                } catch (completionError) {
                  reportDiagnostic(
                    "edit-undo",
                    "Failed to complete the interrupted revert:",
                    completionError,
                  );
                  defeated ??= rest.member;
                }
              }
              break;
            }
          }
          if (defeated !== undefined) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: new DomainError("E_UNDO_REVERT_FAILED", {
                    path: defeated.displayPath,
                  }).message,
                },
              ],
              isError: true,
              details: {},
            };
          }
          return undefined;
        },
        clearAfterWrites: async () => {
          await clearUndoTransaction(txnId, sessionKey);
          try {
            await dropCutIntent(txnId);
          } catch (error) {
            reportDiagnostic("edit-undo", "Failed to clear the revert intent after commit:", error);
          }
        },
      }),
  );
}

export function regEditUndo(pi: ExtensionAPI): void {
  pi.registerTool(
    scopedTool({
      name: "undo_last_edit",
      label: "Undo Last Edit",
      description: loadP("../prompts/undo-last-edit.md"),
      promptSnippet: loadP("../prompts/undo-last-edit-snippet.md"),
      promptGuidelines: loadGuide("../prompts/undo-last-edit-guidelines.md"),
      parameters: Type.Object(
        {
          path: Type.String({
            minLength: 1,
            description: "Path to the file to undo",
          }),
        },
        { additionalProperties: false },
      ),

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        try {
          const path = params.path;
          const absolutePath = toCwd(path, ctx.cwd);
          const sessionKey = sessionKeyFor(
            // SAFETY: the pi context is typed for the extension host, which exposes `sessionManager`
            // SAFETY: beyond the tool's declared context; the resolver refuses a missing manager.
            ctx as unknown as { sessionManager?: { getSessionId(): string } },
          );
          const mutationTargetPath = await resolveTarget(absolutePath);

          const undo = await getUndo(mutationTargetPath, sessionKey);
          if (!undo) {
            return {
              content: [
                {
                  type: "text",
                  text: `No undo history for ${path}. There is no previous edit to revert.`,
                },
              ],
              isError: true,
              details: {},
            };
          }

          // Ref: docs/adr/0019-eol-rewrite-normalized-undo-and-the-eol-config.md
          const effectiveEnding = undo.effectiveEnding ?? undo.originalEnding;
          if (undo.transactionId !== null && undo.transactionId !== undefined) {
            try {
              return await undoCorrelatedTransaction(
                undo.transactionId,
                mutationTargetPath,
                path,
                ctx,
                sessionKey,
              );
            } catch (error) {
              reportDiagnostic("edit-undo", "Unexpected failure in correlated undo:", error);
              const stamped = withPayloadSubject(error, "undo_last_edit");
              if (stamped instanceof DomainError && stamped.code === "E_BAD_PAYLOAD") {
                return {
                  content: [{ type: "text" as const, text: stamped.message }],
                  isError: true,
                  details: {},
                };
              }
              const err = error as { name?: string; message?: string };
              return {
                content: [
                  {
                    type: "text" as const,
                    text: new DomainError("E_UNKNOWN", {
                      errorName: err.name ?? "Error",
                      message: err.message ?? String(error),
                    }).message,
                  },
                ],
                isError: true,
                details: {},
              };
            }
          }

          const member: UndoMember = {
            absolutePath: mutationTargetPath,
            displayPath: path,
            content: undo.content,
            bom: undo.bom,
            ending: undo.originalEnding,
            effectiveEnding,
            preImageMixed: undo.preImageMixed === true,
            hashes: undo.hashes,
            resultContent: undo.resultContent,
            snapshotHash: undo.snapshotHash ?? null,
            rawPre: undo.rawPre ?? null,
            anchorGeneration: undo.anchorGeneration ?? 0,
          };
          return withFileMutationQueue(mutationTargetPath, async () =>
            restoreUndoMembers([member], mutationTargetPath, sessionKey, {
              byteExact: false,
              beforeWrites: async () => undefined,
              writeRestored: async (plans) => {
                // SAFETY: single-file durability writes exactly the one plan it was handed.
                await writeAtomic(mutationTargetPath, plans[0]!.restoreBytes);
                return undefined;
              },
              clearAfterWrites: async () => {
                await clearUndo(mutationTargetPath, sessionKey);
              },
            }),
          );
        } catch (error) {
          throw withPayloadSubject(error, "undo_last_edit");
        }
      },
    }),
  );
}
