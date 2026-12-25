import { type ServedSpan } from "../served-spans.js";
import { commitServe, recordDiffServes } from "../served-session/serve-commit.js";
import { notifyMutatedFile } from "../mutated-files.js";
import { toCwd as defaultToCwd } from "../paths.js";
import { resolveTarget as defaultResolveTarget } from "../fs-write.js";
import { sessionKeyFor as defaultSessionKeyFor } from "../served-session/session.js";
import { finalizeToolResult as defaultFinalizeToolResult } from "../edit-response.js";
import type { EditDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";

/**
 * The changed line span of one mutated file, or an empty list meaning "whole file".
 *
 * Empty means whole file: the io-bridge adapter maps an empty list to a whole-file write, and
 * the bridge resolves a whole-file write the same way — so an unnamed span stays honest instead of
 * inventing a line. A non-integer, a zero, or an inverted pair would be refused
 * downstream (`isValidRange` in the v2 contract) or would name lines the file never had.
 */
function toChangedRanges(first: number | undefined, last: number | undefined): ServedSpan[] {
  if (first === undefined || last === undefined) return [];
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first) return [];
  return [{ startLine: first, lineCount: last - first + 1 }];
}

function editDefaults(): EditDeps {
  return {
    finalizeToolResult: defaultFinalizeToolResult,
    recordDiffServes,
    resolveTarget: defaultResolveTarget,
    toCwd: defaultToCwd,
    sessionKeyFor: defaultSessionKeyFor,
  };
}

async function handleEdit(
  deps: EditDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
): Promise<{ content: ServedBlocks } | undefined> {
  if (event.toolName !== "edit" && event.toolName !== "undo_last_edit") return undefined;
  const details = event.details as import("../edit-response.js").EditDetails | undefined;
  if (details?.metrics?.classification === "noop") return undefined;
  if (!details?.diff) return undefined;
  // Ref: docs/spec/served-state-range-verification.md — a dry run's rows are hypothetical: nothing it shows is addressable, so record no serve.
  if (details.dryRun === true) return undefined;

  const { content, servedRows } = deps.finalizeToolResult(details);
  if (details.servedByPath && details.servedByPath.length > 0) {
    for (const entry of details.servedByPath) {
      if (entry.servedRows.length === 0) continue;
      const resolvedPath = await deps.resolveTarget(deps.toCwd(entry.path, ctx.cwd));
      notifyMutatedFile({
        filePath: resolvedPath,
        kind: "edit",
        ranges: toChangedRanges(entry.firstChangedLine, entry.lastChangedLine),
        sourceTool: event.toolName === "undo_last_edit" ? "undo_last_edit" : "edit",
      });
      await commitServe({
        contentHash: entry.contentHash,
        mirrorOnly: true,
        sessionKey: deps.sessionKeyFor(ctx),
        path: resolvedPath,
        servedRows: entry.servedRows,
        // Ref: https://github.com/Rianico/pi-better-edit/issues/395 — materialization granted the leases; mirror-only.
        spans:
          entry.resultLineCount !== undefined && entry.resultLineCount > 0
            ? { kind: "page", lineCount: entry.resultLineCount }
            : { kind: "rows" },
        source: "diff",
        record: {
          kind: "diff",
          ...(entry.resultLineCount !== undefined
            ? { resultLineCount: entry.resultLineCount }
            : {}),
          ...(entry.firstChangedLine !== undefined
            ? { firstChangedLine: entry.firstChangedLine }
            : {}),
          ...(entry.lastChangedLine !== undefined
            ? { lastChangedLine: entry.lastChangedLine }
            : {}),
        },
        recorder: deps.recordDiffServes,
      });
    }
  } else if (servedRows && servedRows.length > 0) {
    const rawInput = event.input as Record<string, unknown> | undefined;
    const rawPath = rawInput?.file ?? rawInput?.path;
    if (typeof rawPath === "string") {
      const resolvedPath = await deps.resolveTarget(deps.toCwd(rawPath, ctx.cwd));
      notifyMutatedFile({
        filePath: resolvedPath,
        kind: "edit",
        ranges: toChangedRanges(details.firstChangedLine, details.lastChangedLine),
        sourceTool: event.toolName === "undo_last_edit" ? "undo_last_edit" : "edit",
      });
      await commitServe({
        ...(details.contentHash !== undefined ? { contentHash: details.contentHash } : {}),
        sessionKey: deps.sessionKeyFor(ctx),
        mirrorOnly: true,
        path: resolvedPath,
        servedRows,
        // Ref: https://github.com/Rianico/pi-better-edit/issues/395 — materialization granted the leases; mirror-only.
        spans:
          details.resultLineCount !== undefined && details.resultLineCount > 0
            ? { kind: "page", lineCount: details.resultLineCount }
            : { kind: "rows" },
        source: "diff",
        record: {
          kind: "diff",
          ...(details.resultLineCount !== undefined
            ? { resultLineCount: details.resultLineCount }
            : {}),
          ...(details.firstChangedLine !== undefined
            ? { firstChangedLine: details.firstChangedLine }
            : {}),
          ...(details.lastChangedLine !== undefined
            ? { lastChangedLine: details.lastChangedLine }
            : {}),
        },
        recorder: deps.recordDiffServes,
      });
    }
  } else if (
    event.toolName === "undo_last_edit" &&
    details.resultLineCount !== undefined &&
    details.resultLineCount > 0
  ) {
    // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — undo already recorded its mirror/leasing dense-bound; only the seam notifications fire here.
    const rawInput = event.input as Record<string, unknown> | undefined;
    const rawPath = rawInput?.file ?? rawInput?.path;
    if (typeof rawPath === "string") {
      const resolvedPath = await deps.resolveTarget(deps.toCwd(rawPath, ctx.cwd));
      notifyMutatedFile({
        filePath: resolvedPath,
        kind: "edit",
        ranges: toChangedRanges(details.firstChangedLine, details.lastChangedLine),
        sourceTool: "undo_last_edit",
      });
      await commitServe({
        sessionKey: deps.sessionKeyFor(ctx),
        path: resolvedPath,
        servedRows: [],
        spans: { kind: "page", lineCount: details.resultLineCount },
        source: "diff",
        record: {
          kind: "diff",
          resultLineCount: details.resultLineCount,
          ...(details.firstChangedLine !== undefined
            ? { firstChangedLine: details.firstChangedLine }
            : {}),
          ...(details.lastChangedLine !== undefined
            ? { lastChangedLine: details.lastChangedLine }
            : {}),
        },
        recorder: deps.recordDiffServes,
      });
    }
  }
  return { content };
}

export function createEditHooks(overrides: Partial<EditDeps> = {}): {
  onEdit: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks } | undefined>;
} {
  const deps: EditDeps = { ...editDefaults(), ...overrides };

  return {
    onEdit: (event, ctx) => handleEdit(deps, event, ctx),
  };
}
