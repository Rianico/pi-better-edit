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
import { toLF, stripBOM, genDiffFromLines, restoreEndings, type LineEnding } from "./edit-diff.js";
import { visLines, splitLines, errCode } from "./utils.js";
import { loadP, loadGuide } from "./prompts.js";
import { buildMetrics, type EditDetails } from "./edit-response.js";
import { DomainError, withPayloadSubject } from "./domain-errors.js";
import { ANCHOR_GENERATION } from "./hashline/canon-epoch.js";
import { lineHashes } from "./hashline/anchor-allocator.js";
import { endingName } from "./eol-config.js";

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
import { anchorWordOf } from "./snapshot-lineage.js";
import { changedRange } from "./hashline/apply.js";
import { reportDiagnostic } from "./diagnostics.js";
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

/** A row's terminator narrowed to the three known endings; anything else reads as absent. */
function knownEnding(value: string | null | undefined): LineEnding | undefined {
  return value === "\r\n" || value === "\n" || value === "\r" ? value : undefined;
}

export async function getUndo(path: string, sessionKey: string): Promise<UndoEntry | undefined> {
  try {
    const record = await readUndo(path, sessionKey);
    if (!record) return undefined;
    const originalEnding = knownEnding(record.ending);
    if (originalEnding === undefined) {
      await removeUndo(path, sessionKey);
      return undefined;
    }
    return {
      content: record.content,
      bom: record.bom,
      originalEnding,
      effectiveEnding: knownEnding(record.effectiveEnding) ?? originalEnding,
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
  const ending = knownEnding(row.ending);
  if (ending === undefined) return undefined;
  return {
    absolutePath: row.path,
    displayPath,
    content: row.content,
    bom: row.bom,
    ending,
    effectiveEnding: knownEnding(row.effectiveEnding) ?? ending,
    preImageMixed: row.preImageMixed === 1,
    hashes: row.hashes,
    resultContent: row.resultContent,
    snapshotHash: row.snapshotHash ?? null,
    rawPre: row.rawPre ?? null,
    anchorGeneration: row.anchorGeneration ?? 0,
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
    async () => {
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
        const expectedPost =
          member.bom + restoreEndings(member.resultContent, member.effectiveEnding);
        if (!bytes.equals(Buffer.from(expectedPost, "utf-8"))) {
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

      const plans: {
        member: UndoMember;
        restoreBytes: Buffer;
        diff: string;
        addedByEdit: number;
        removedByEdit: number;
        restoredContentHash: string;
        restoredLineCount: number;
        restoredHashes: string[];
        displacedAnchors: string[];
        restoredRange: { firstChangedLine?: number; lastChangedLine?: number } | null;
      }[] = [];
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
        const restoreBytes =
          member.rawPre !== null && member.rawPre !== undefined
            ? Buffer.from(member.rawPre, "utf-8")
            : Buffer.from(member.bom + restoreEndings(member.content, member.ending), "utf-8");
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
          restoredRange,
        });
      }

      await saveCutIntent(txnId, requestedAbsolutePath, "revert");

      const undoCtx = ctx as { onBeforeUndoWrites?: () => void | Promise<void> };
      if (undoCtx?.onBeforeUndoWrites) await undoCtx.onBeforeUndoWrites();

      const reverted = new Set<string>();
      let defeated: UndoMember | undefined;
      for (const plan of plans) {
        try {
          await writeAtomic(plan.member.absolutePath, plan.restoreBytes);
          reverted.add(plan.member.absolutePath);
          const seam = (
            ctx as { onUndoBetweenWrites?: (writtenAbsolutePath: string) => void | Promise<void> }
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

      const sections: {
        member: UndoMember;
        diff: string;
        addedByEdit: number;
        removedByEdit: number;
      }[] = [];
      const deferredSyncWarnings: string[] = [];
      let requestedContentHash = "";
      let requestedLineCount = 0;
      let requestedRange: { firstChangedLine?: number; lastChangedLine?: number } | null = null;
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
          // Ref: docs/spec/content-addressed-line-identity-mvcc.md
          reportDiagnostic("edit-undo", "Failed to commit the undo restore transaction:", error);
          deferredSyncWarnings.push(DEFERRED_STORE_SYNC_WARNING);
        }

        if (member.absolutePath === requestedAbsolutePath) {
          requestedContentHash = plan.restoredContentHash;
          requestedLineCount = visLines(member.content).length;
          requestedRange = plan.restoredRange;
        }
        sections.push({
          member,
          diff: plan.diff,
          addedByEdit: plan.addedByEdit,
          removedByEdit: plan.removedByEdit,
        });
      }

      await clearUndoTransaction(txnId, sessionKey);
      try {
        await dropCutIntent(txnId);
      } catch (error) {
        reportDiagnostic("edit-undo", "Failed to clear the revert intent after commit:", error);
      }

      const names = members.map((m) => m.displayPath).join(", ");
      const parts: string[] = [`Undone last edit on ${names}.`];
      for (const section of sections) {
        if (section.addedByEdit > 0 || section.removedByEdit > 0) {
          parts.push(
            `Removed ${section.addedByEdit} line(s) that were added and restored ${section.removedByEdit} line(s) that were removed.`,
          );
        }
      }
      parts.push(
        deferredSyncWarnings.length > 0
          ? "Files reverted; store synchronization is deferred (see the warning below), so the diff rows are not anchored for follow-up edits until the next read."
          : "Files reverted; diff rows carry fresh anchors for follow-up edits.",
      );
      parts.push(...deferredSyncWarnings);

      const totalAdded = sections.reduce((sum, s) => sum + s.addedByEdit, 0);
      const totalRemoved = sections.reduce((sum, s) => sum + s.removedByEdit, 0);
      const details: EditDetails = {
        diff: sections.map((s) => `--- ${s.member.displayPath} ---\n${s.diff}`).join("\n"),
        ...(requestedRange?.firstChangedLine !== undefined
          ? { firstChangedLine: requestedRange.firstChangedLine }
          : {}),
        ...(requestedRange?.lastChangedLine !== undefined
          ? { lastChangedLine: requestedRange.lastChangedLine }
          : {}),
        resultLineCount: requestedLineCount,
        contentHash: requestedContentHash,
        ...(deferredSyncWarnings.length > 0 ? { warnings: deferredSyncWarnings } : {}),
        metrics: buildMetrics({
          classification: "applied",
          editsAttempted: sections.length,
          noopEditsCount: 0,
          warningsCount: deferredSyncWarnings.length,
          ...(requestedRange?.firstChangedLine !== undefined
            ? { firstChangedLine: requestedRange.firstChangedLine }
            : {}),
          ...(requestedRange?.lastChangedLine !== undefined
            ? { lastChangedLine: requestedRange.lastChangedLine }
            : {}),
          addedLines: totalRemoved,
          removedLines: totalAdded,
        }),
      };
      return {
        content: [{ type: "text" as const, text: parts.join("\n") }],
        details,
      };
    },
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

          return withFileMutationQueue(mutationTargetPath, async () => {
            const currentBytes = await readBytes(mutationTargetPath).catch((error: unknown) => {
              if (errCode(error) === "ENOENT") return undefined;
              throw error;
            });

            if (currentBytes === undefined) {
              return {
                content: [
                  {
                    type: "text",
                    text: new DomainError("E_UNDO_STALE", { path, reason: "deleted" }).message,
                  },
                ],
                isError: true,
                details: {},
              };
            }
            if (
              !currentBytes.equals(
                Buffer.from(
                  undo.bom + restoreEndings(undo.resultContent, effectiveEnding),
                  "utf-8",
                ),
              )
            ) {
              return {
                content: [
                  {
                    type: "text",
                    text: new DomainError("E_UNDO_STALE", { path, reason: "modified" }).message,
                  },
                ],
                isError: true,
                details: {},
              };
            }
            const currentRaw = currentBytes.toString("utf-8");

            const { text: currentStripped } = stripBOM(currentRaw);
            const currentNormalized = toLF(currentStripped);
            const rawAnchorsReusable = isCurrentRawAnchorGeneration(undo.anchorGeneration);
            const restoredContentHash = isCurrentSnapshotEpoch(undo.snapshotHash)
              ? undo.snapshotHash
              : snapshotHashFor(undo.content);
            const restoredLineCount = splitLines(undo.content).length;
            // Ref: docs/.archive_adrs/0013-pos-free-roundtrip-optimization.md
            const currentHashes = await currentHashesFor(currentNormalized, mutationTargetPath);
            let restoredHashes: string[];
            let restoredWords: Set<number> | undefined;
            try {
              const packed = await anchorsAndAnchorWordsForSnapshotHash(
                mutationTargetPath,
                restoredContentHash,
              );
              if (packed !== undefined) {
                restoredHashes = packed.anchors;
                restoredWords = packed.words;
              } else {
                restoredHashes = rawAnchorsReusable
                  ? undo.hashes
                  : await restoreHashes(undo.content, mutationTargetPath);
              }
            } catch (error) {
              reportDiagnostic("edit-undo", "Failed to load anchors for undo restore:", error);
              restoredHashes = rawAnchorsReusable
                ? undo.hashes
                : await restoreHashes(undo.content, mutationTargetPath);
            }
            const remainingUndoCounts = new Map<string, number>();
            const restoredLines = visLines(undo.content);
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
            const restoredRange = changedRange(currentNormalized, undo.content);
            const undoDiffResult = genDiffFromLines({
              oldContent: currentNormalized,
              newContent: undo.content,
              oldLines: currentLines,
              newLines: restoredLines,
              contextLines: 1,
              newContentHashes: restoredHashes,
              oldContentHashes: currentHashes,
            });
            const undoDiff = undoDiffResult.diff;
            const displacedAnchors =
              restoredWords !== undefined
                ? displacedAnchorsOfWords(currentHashes, restoredWords)
                : displacedAnchorsOf(currentHashes, restoredHashes);

            const deferredSyncWarnings: string[] = [];

            await writeAtomic(
              mutationTargetPath,
              undo.bom + restoreEndings(undo.content, effectiveEnding),
            );

            try {
              await adoptPinnedSnapshotFor(
                {
                  path: mutationTargetPath,
                  snapshotHash: restoredContentHash,
                  lineCount: restoredLineCount,
                  hashes: restoredHashes,
                  content: undo.content,
                },
                {
                  retireLeases: true,
                  leases: { sessionKey, denseHashes: restoredHashes },
                  servedMirror: {
                    sessionKey,
                    denseHashes: restoredHashes,
                    shape: { lineCount: restoredLineCount, clearFrom: 0 },
                    retireAnchors: displacedAnchors,
                  },
                },
              );
            } catch (error) {
              reportDiagnostic(
                "edit-undo",
                "Failed to commit the undo restore transaction:",
                error,
              );
              deferredSyncWarnings.push(DEFERRED_STORE_SYNC_WARNING);
            }

            await clearUndo(mutationTargetPath, sessionKey);

            const parts: string[] = [`Undone last edit on ${path}.`];
            if (linesAddedByEdit > 0 || linesRemovedByEdit > 0) {
              parts.push(
                `Removed ${linesAddedByEdit} line(s) that were added and restored ${linesRemovedByEdit} line(s) that were removed.`,
              );
            }
            if (undo.preImageMixed) {
              parts.push(
                `Restored at ${endingName(effectiveEnding)}; the pre-edit mixture is not restored.`,
              );
            }
            parts.push(
              deferredSyncWarnings.length > 0
                ? "File reverted; store synchronization is deferred (see the warning below), so the diff rows are not anchored for follow-up edits until the next read."
                : "File reverted; diff rows carry fresh anchors for follow-up edits.",
            );
            parts.push(...deferredSyncWarnings);

            const firstChangedLine =
              restoredRange?.firstChangedLine ?? undoDiffResult.firstChangedLine;
            const lastChangedLine =
              restoredRange?.lastChangedLine ?? undoDiffResult.lastChangedLine;
            const details: EditDetails = {
              diff: undoDiff,
              ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
              ...(lastChangedLine !== undefined ? { lastChangedLine } : {}),
              resultLineCount: visLines(undo.content).length,
              contentHash: restoredContentHash,
              ...(deferredSyncWarnings.length > 0 ? { warnings: deferredSyncWarnings } : {}),
              metrics: buildMetrics({
                classification: "applied",
                editsAttempted: 1,
                noopEditsCount: 0,
                warningsCount: deferredSyncWarnings.length,
                ...(restoredRange?.firstChangedLine !== undefined
                  ? { firstChangedLine: restoredRange.firstChangedLine }
                  : {}),
                ...(restoredRange?.lastChangedLine !== undefined
                  ? { lastChangedLine: restoredRange.lastChangedLine }
                  : {}),
                addedLines: linesRemovedByEdit,
                removedLines: linesAddedByEdit,
              }),
            };
            return {
              content: [
                {
                  type: "text",
                  text: parts.join("\n"),
                },
              ],
              details,
            };
          });
        } catch (error) {
          throw withPayloadSubject(error, "undo_last_edit");
        }
      },
    }),
  );
}
