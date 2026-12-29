import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import {
  findServedHashEcho,
  findServedPrefixMismatches,
  buildServedWritePrefixNote,
  LITERAL_BYPASS_NOTICE,
  denseServeRows,
} from "../serve-render.js";
import { refusalTally } from "../served-session/refusal-tally.js";
import { splitLines } from "../utils.js";
import { commitServe, recordDiffServes } from "../served-session/serve-commit.js";
import { notifyMutatedFile } from "../mutated-files.js";
import { clearUndo as defaultClearUndo } from "../edit-undo.js";
import {
  createSessionHandle,
  sessionKeyFor as defaultSessionKeyFor,
} from "../served-session/session.js";
import { snapshotHashFor } from "../snapshot-store";
import { BASH_AUTO_READ_LABEL } from "../bash-view-banner.js";
import { formatPageHeader } from "../file-content/served-header.js";
import { readNormFile as defaultReadNormFile } from "../file-reader.js";
import { loadFileKindAndText as defaultLoadFileKindAndText } from "../file-kind.js";
import { toCwd as defaultToCwd } from "../paths.js";
import { resolveTarget as defaultResolveTarget } from "../fs-write.js";
import { valAccess as defaultValAccess } from "../validation.js";
import { visLines as defaultVisLines } from "../utils.js";
import { fmtReadPreview as defaultFmtReadPreview } from "../file-content/preview.js";
import { reportDiagnostic } from "../diagnostics.js";
import { AUTO_READ_MAX, SERVED_MAX_LINES } from "../constants.js";
import type { WriteDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";

function writeDefaults(): WriteDeps {
  return {
    clearUndo: defaultClearUndo,
    resolveTarget: defaultResolveTarget,
    toCwd: defaultToCwd,
    valAccess: defaultValAccess,
    loadFileKindAndText: defaultLoadFileKindAndText,
    readNormFile: defaultReadNormFile,
    fmtReadPreview: defaultFmtReadPreview,
    recordDiffServes,
    sessionKeyFor: defaultSessionKeyFor,
    visLines: defaultVisLines,
  };
}

async function handleWrite(
  deps: WriteDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
): Promise<{ content: ServedBlocks; details?: unknown } | undefined> {
  const rawInput = event.input as Record<string, unknown> | undefined;
  const writtenPath = rawInput?.file ?? rawInput?.path;
  if (typeof writtenPath === "string") {
    try {
      const sessionKey = deps.sessionKeyFor(ctx);
      await deps.clearUndo(await deps.resolveTarget(deps.toCwd(writtenPath, ctx.cwd)), sessionKey);
    } catch (error) {
      reportDiagnostic("lifecycle-hooks", "Failed to clear undo after write:", error);
    }
  }
  if (typeof writtenPath !== "string") return undefined;
  try {
    const resolvedPath = await deps.resolveTarget(deps.toCwd(writtenPath, ctx.cwd));
    await deps.valAccess(resolvedPath, writtenPath);
    const file = await deps.loadFileKindAndText(resolvedPath, {
      maxLines: SERVED_MAX_LINES,
      displayPath: writtenPath,
    });
    if (file.kind !== "text") return undefined;
    const { normalized, fileHashes, absolutePath } = await deps.readNormFile(writtenPath, ctx.cwd, {
      maxLines: SERVED_MAX_LINES,
      preloadedFile: file,
    });
    const preview = await deps.fmtReadPreview(
      normalized,
      {},
      fileHashes,
      absolutePath,
      DEFAULT_MAX_BYTES,
      AUTO_READ_MAX,
    );
    let literalBypass = false;
    let prefixNotes: string[] = [];
    const sessionKey = deps.sessionKeyFor(ctx);
    try {
      const rawContent = (event.input as Record<string, unknown> | undefined)?.content;
      const rawMode = (event.input as Record<string, unknown> | undefined)?.mode;
      if (typeof rawContent === "string") {
        const handle = createSessionHandle(sessionKey, absolutePath);
        const served = await handle.load();
        let canonDigests: (string | null)[] = [];
        try {
          canonDigests = await handle.loadCanonDigests();
        } catch {
          canonDigests = [];
        }
        if (rawMode === "literal") {
          const reproduction = findServedHashEcho(splitLines(rawContent), served, canonDigests, 1);
          if (reproduction) literalBypass = true;
        }
        const mismatches = findServedPrefixMismatches(
          splitLines(rawContent),
          served,
          canonDigests,
          1,
        );
        prefixNotes = mismatches.map((mismatch) =>
          buildServedWritePrefixNote({
            line: mismatch.line,
            anchor: mismatch.anchor,
            servedLine: mismatch.servedLine,
          }),
        );
      }
    } catch (error) {
      reportDiagnostic(
        "lifecycle-hooks",
        "Failed to evaluate served prefix notes after write:",
        error,
      );
      prefixNotes = [];
    }
    const resultLineCount = deps.visLines(normalized).length;
    notifyMutatedFile({ filePath: absolutePath, kind: "write", ranges: [], sourceTool: "write" });
    await commitServe({
      sessionKey,
      path: absolutePath,
      servedRows: denseServeRows(fileHashes),
      contentHash: snapshotHashFor(normalized),
      spans: { kind: "page", lineCount: resultLineCount },
      source: "auto-read",
      content: normalized,
      record: { kind: "diff", resultLineCount, firstChangedLine: 1 },
      recorder: deps.recordDiffServes,
    });
    try {
      refusalTally.clear(sessionKey, absolutePath);
    } catch {
      // HACK: refused-row cleanup is best-effort; a store failure must not fail the auto-read.
    }
    const autoReadHeader = formatPageHeader({
      label: BASH_AUTO_READ_LABEL,
      file: writtenPath,
      totalLines: resultLineCount,
      ...(preview.truncation === undefined
        ? {}
        : { shownRange: { startLine: 1, endLine: preview.truncation.outputLines } }),
      ...(preview.truncation?.truncatedBy === "bytes"
        ? { stoppedAtBytes: preview.truncation.maxBytes }
        : {}),
    });
    return {
      content: [
        ...(event.content ?? []),
        {
          type: "text",
          text: `\n\n${autoReadHeader}\n${preview.text}`,
        },
        ...(literalBypass ? [{ type: "text" as const, text: LITERAL_BYPASS_NOTICE }] : []),
        ...prefixNotes.map((note) => ({ type: "text" as const, text: note })),
      ],
      ...(literalBypass
        ? {
            details: {
              metrics: {
                classification: "applied" as const,
                edits_attempted: 0,
                edits_noop: 0,
                warnings: 0,
                literalDeclarations: 1,
              },
            },
          }
        : {}),
    };
  } catch (error) {
    reportDiagnostic("lifecycle-hooks", "Auto-read after write failed:", error);
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [
        ...(event.content ?? []),
        { type: "text", text: `\n\n[Auto-read failed: ${message}]` },
      ],
    };
  }
}

export function createWriteHooks(overrides: Partial<WriteDeps> = {}): {
  onWrite: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks; details?: unknown } | undefined>;
} {
  const deps: WriteDeps = { ...writeDefaults(), ...overrides };

  return {
    onWrite: (event, ctx) => handleWrite(deps, event, ctx),
  };
}
