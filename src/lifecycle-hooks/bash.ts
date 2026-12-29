import { stripBOM, toLF } from "../edit-diff.js";
import { applySliceOps, isSliceOp } from "../bash-classifier.js";
import { resolveTarget as defaultResolveTarget } from "../fs-write.js";
import { toCwd as defaultToCwd } from "../paths.js";
import { valAccess as defaultValAccess } from "../validation.js";
import { loadFileKindAndText as defaultLoadFileKindAndText } from "../file-kind.js";
import { readNormFile as defaultReadNormFile } from "../file-reader.js";
import { fmtReadPreview as defaultFmtReadPreview } from "../file-content/preview.js";
import { visLines as defaultVisLines } from "../utils.js";
import { runDisplayTransform as defaultRunDisplayTransform } from "../bash-display-transform.js";
import { recordDiffServes } from "../served-session/serve-commit.js";
import { sessionKeyFor as defaultSessionKeyFor } from "../served-session/session.js";
import { resolveBashViewMode } from "../bash-view-config.js";
import { bashBanner } from "../bash-view-banner.js";
import { reportDiagnostic, reportWarning } from "../diagnostics.js";
import { DomainError } from "../domain-errors.js";
import type { Decision } from "../bash-conversion/decide.js";
import type { CompoundSegment } from "../bash-classifier.js";
import type { ServedRow } from "../serve-render.js";
import { servePureViewBlock } from "./bash-view.js";
import { handleBashMultiView } from "./bash-multiview.js";
import {
  handleBashFilesList,
  handleBashMultiSearch,
  handleBashRecursiveSearch,
  handleBashSearch,
} from "./bash-search.js";
import { applySliceToServedRows, singleTextBlock } from "./bash-parse.js";
import { resolveSegmentFile } from "./bash-target.js";
import type { BashDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";

function bashDefaults(): BashDeps {
  return {
    resolveTarget: defaultResolveTarget,
    toCwd: defaultToCwd,
    valAccess: defaultValAccess,
    loadFileKindAndText: defaultLoadFileKindAndText,
    readNormFile: defaultReadNormFile,
    fmtReadPreview: defaultFmtReadPreview,
    recordDiffServes,
    sessionKeyFor: defaultSessionKeyFor,
    visLines: defaultVisLines,
    runDisplayTransform: defaultRunDisplayTransform,
  };
}

// Ref: docs/.archive_adrs/0039-compound-bash-view-interception.md
async function handleBashCompound(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  compound: { kind: "pureCompound"; segments: CompoundSegment[]; baseDir?: string },
): Promise<{ content: ServedBlocks } | undefined> {
  const dbg = (...a: unknown[]) => {
    if (process.env.PI_HASHLINE_DEBUG === "1") reportDiagnostic("lifecycle-hooks", "[peel]", ...a);
  };
  dbg("segments", compound.segments.map((x) => x.kind).join(","));
  const blocks = compound.segments.filter(
    (segment) => segment.kind === "view" || segment.kind === "search",
  );
  if (blocks.length === 0) return undefined;
  const effCwd = compound.baseDir === undefined ? ctx.cwd : deps.toCwd(compound.baseDir, ctx.cwd);
  const stdoutText = singleTextBlock(event);
  if (stdoutText === undefined) return undefined;
  const observed = toLF(stripBOM(stdoutText).text);
  const parts: string[] = [];
  let renderedBlocks = 0;
  let pos = 0;
  try {
    for (const segment of compound.segments) {
      const candidates = await segmentExpectedVariants(deps, segment, effCwd);
      dbg(
        segment.kind,
        "candidates",
        candidates === undefined ? "UNDEF" : candidates.map((c) => c.length),
      );
      if (candidates === undefined) break;
      let consumed: string | undefined;
      for (const candidate of candidates) {
        if (observed.startsWith(candidate, pos)) {
          consumed = candidate;
          break;
        }
      }
      if (consumed === undefined) {
        dbg(segment.kind, "NO-CONSUME halt");
        break;
      }
      if (segment.kind === "glue") {
        if (consumed !== "") parts.push(consumed);
        pos += consumed.length;
        continue;
      }
      const rendered = await renderVerifiedBlock(
        deps,
        event,
        ctx,
        segment,
        observed.slice(pos, pos + consumed.length),
        compound.baseDir,
      );
      if (rendered === undefined) {
        dbg(segment.kind, "RENDER-UNDEF halt");
        break;
      }
      parts.push(rendered);
      renderedBlocks++;
      pos += consumed.length;
    }
  } catch {
    // HACK: one unexpected render failure falls back to raw output; renderedBlocks === 0 returns undefined.
  }
  dbg("done", { renderedBlocks, pos, len: observed.length });
  if (renderedBlocks === 0) return undefined;
  const rest = observed.slice(pos);
  if (rest !== "" && rest !== "\n") {
    return { content: [{ type: "text", text: parts.join("") + rest }] };
  }
  return {
    content: [{ type: "text", text: parts.join("") + (rest === "\n" ? "\n" : "") }],
  };
}

// Ref: docs/.archive_adrs/0039-compound-bash-view-interception.md
async function renderVerifiedBlock(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  segment: CompoundSegment,
  slice: string,
  baseDir: string | undefined,
): Promise<string | undefined> {
  const withBase = baseDir === undefined ? {} : { baseDir };
  if (segment.kind === "view") {
    const res = await servePureViewBlock(deps, event, ctx, { ...segment, ...withBase }, slice);
    if (res === undefined) return undefined;
    const text = res.content[0]?.text;
    if (typeof text !== "string") return undefined;
    return text.endsWith("\n") ? text : `${text}\n`;
  }
  if (segment.kind !== "search" || segment.family.kind !== "pureSearch") return undefined;
  if (slice === "") {
    const file = segment.family.search.filePath;
    return `${bashBanner("search")}\n[${file} (0 matches)]\n`;
  }
  const res = await handleBashSearch(
    deps,
    event,
    ctx,
    { ...segment.family.search, ...withBase },
    slice,
  );
  if (res === undefined) return undefined;
  const text = res.content[0]?.text;
  if (typeof text !== "string") return undefined;
  return text.endsWith("\n") ? text : `${text}\n`;
}

// Ref: docs/.archive_adrs/0039-compound-bash-view-interception.md
async function segmentExpectedVariants(
  deps: BashDeps,
  segment: CompoundSegment,
  effCwd: string,
): Promise<string[] | undefined> {
  // Ref: docs/.archive_adrs/0039-compound-bash-view-interception.md
  if (segment.kind === "raw") return undefined;

  if (segment.kind === "glue") {
    return [segment.glue.expectedText];
  }
  if (segment.kind === "view") {
    const resolved = await resolveSegmentFile(deps, segment.filePath, effCwd);
    if (resolved === undefined) return undefined;
    const intervals = applySliceOps(segment.ops.filter(isSliceOp), resolved.allLines.length);
    if (segment.lineNumbered === true) {
      if (intervals.length === 0) return [""];
      const numbered = resolved.allLines.map(
        (line, index) => `${String(index + 1).padStart(6)}\t${line}`,
      );
      return variantsOf(numbered.join("\n"));
    }
    if (intervals.length === 0) return [""];
    const selected: string[] = [];
    for (const iv of intervals) selected.push(...resolved.allLines.slice(iv.lo - 1, iv.hi));
    return variantsOf(selected.join("\n"));
  }
  const family = segment.family;
  if (family.kind !== "pureSearch") return undefined;
  // Ref: docs/.archive_adrs/0048-bash-serve-admission-display-context-compound.md
  if (family.search.context !== undefined) return undefined;
  const resolved = await resolveSegmentFile(deps, family.search.filePath, effCwd);
  if (resolved === undefined) return undefined;
  const rows: ServedRow[] = [];
  for (let i = 0; i < resolved.diskLines.length; i++) {
    const content = resolved.diskLines[i];
    if (content === undefined || !content.includes(family.search.pattern)) continue;
    const hash = resolved.fileHashes[i];
    if (hash === undefined) return undefined;
    rows.push({ position: i, hash });
  }
  const shown = applySliceToServedRows(rows, family.search.sliceOps ?? []);
  if (shown.length === 0) return [""];
  const text = shown
    .map((row) => `${row.position + 1}:${resolved.diskLines[row.position]}`)
    .join("\n");
  return variantsOf(text);
}

function variantsOf(base: string): string[] {
  return base === "" ? [""] : [`${base}\n`, base];
}

// Ref: docs/.archive_adrs/0033-bash-view-interception.md
async function renderDecision(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
  decision: Decision,
): Promise<{ content: ServedBlocks } | undefined> {
  if (decision.kind === "pureSearch") {
    return await handleBashSearch(deps, event, ctx, decision.search);
  }
  if (decision.kind === "pureMultiSearch") {
    return await handleBashMultiSearch(deps, event, ctx, decision.search);
  }
  if (decision.kind === "pureRecursiveSearch") {
    return await handleBashRecursiveSearch(deps, event, ctx, decision.search);
  }
  if (decision.kind === "pureFilesList") {
    return await handleBashFilesList(deps, event, ctx, decision.search);
  }
  // Ref: docs/.archive_adrs/0049-multi-file-bash-views.md
  if (decision.kind === "pureMultiView") {
    return await handleBashMultiView(deps, event, ctx, decision.view);
  }
  if (decision.kind === "pureCompound") {
    return await handleBashCompound(deps, event, ctx, decision);
  }
  if (decision.kind !== "pureView") {
    // Ref: docs/.archive_adrs/0033-bash-view-interception.md
    const debugValue = process.env.PI_HASHLINE_DEBUG;
    if (debugValue === "1" || debugValue === "true") {
      reportDiagnostic("lifecycle-hooks", `[bash-view] pass-through (${decision.reason})`);
    }
    return undefined;
  }
  return await servePureViewBlock(deps, event, ctx, decision.view, singleTextBlock(event));
}

// Ref: docs/.archive_adrs/0033-bash-view-interception.md
async function handleBash(
  deps: BashDeps,
  event: ToolResultEvent,
  ctx: ToolContext,
): Promise<{ content: ServedBlocks; details?: unknown } | undefined> {
  if (event.toolName !== "bash") return undefined;
  if (resolveBashViewMode(ctx.cwd) === "off") return undefined;
  if (event.isError) return undefined;
  const rawInput = event.input as Record<string, unknown> | undefined;
  const command = rawInput?.command;
  if (typeof command !== "string" || command.trim() === "") return undefined;
  // SAFETY: the runtime hands bash a `BashToolDetails`, while the event type
  // SAFETY: declares `EditDetails` for every tool. The assertion only widens the
  // SAFETY: read to an optional `truncation`; the guard below re-checks the shape
  // SAFETY: structurally before either field is touched.

  const bashDetails = event.details as unknown as { truncation?: unknown } | undefined;
  if (bashDetails && typeof bashDetails === "object" && bashDetails.truncation != null) {
    return undefined;
  }
  try {
    const { classifyBashCommand } = await import("../bash-classifier.js");
    const conversion: Decision = classifyBashCommand(command);
    return await renderDecision(deps, event, ctx, conversion);
  } catch (error) {
    const failureCode = error instanceof DomainError ? error.code : undefined;
    if (failureCode === "E_NOT_FOUND" || failureCode === "E_ACCESS") {
      reportWarning(
        "lifecycle-hooks",
        `bash view declined (${failureCode}) — source changed after exec:`,
        command,
        error,
      );
    } else {
      reportDiagnostic("lifecycle-hooks", "Bash view interception failed:", command, error);
    }
    return undefined;
  }
}

export function createBashHooks(overrides: Partial<BashDeps> = {}): {
  onBash: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks; details?: unknown } | undefined>;
} {
  const deps: BashDeps = { ...bashDefaults(), ...overrides };

  return {
    onBash: (event, ctx) => handleBash(deps, event, ctx),
  };
}
