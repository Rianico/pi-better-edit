import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { createReadTool, createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TruncationResult } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { MAX_READ_WINDOWS, SERVED_MAX_LINES } from "./constants.js";
import { HASH_LEN } from "./hashline/alphabet.js";
import type { ServedRow } from "./served-session/serve-render.js";
import { loadHashStore, type HashStore } from "./hash-store.js";
import { scopedTool } from "./store-lifecycle.js";
import { sessionFromContext, sessionKeyFor } from "./served-session/index.js";
import { abortIf } from "./utils.js";
import { loadP, loadGuide } from "./prompts.js";
import {
  decodeNormText,
  decodeUtf8RawBytes,
  loadFileKindAndText,
  prepareFile,
  statKeyOf,
  type LFile,
  type NormText,
  type PrepareResult,
} from "./file-content/index.js";
import {
  DEFAULT_ANCHOR_RADIUS,
  DEFAULT_WINDOW_LIMIT,
  admitReadRequest,
  guardWindowsArray,
  normalizeReadPayload,
  type AdmittedRequest,
  type AnchorResolver,
  type RawReadParams,
  type RenderMode,
  type WindowPlan,
} from "./file-content/admission.js";
import { formatPageHeader } from "./file-content/served-header.js";
import { toCwd } from "./paths.js";
import { DomainError, withPayloadSubject } from "./domain-errors.js";
import {
  hasFullContentObservers,
  hasSlicesContentObservers,
  notifyServedSpans,
  servedRowsToSpans,
  spanTextsForLines,
} from "./served-spans.js";
import { recordAnchorLine, sliceServedLines } from "./served-session/anchor-line-map.js";
import { fileSnap } from "./file-reader.js";
import {
  adoptStatSnapshotFor,
  parseEpoch,
  snapshotHashFor,
  snapshotIOFor,
  upsertSnapshotsFor,
} from "./snapshot-store";
import { defaultHashIdentity } from "./hashline/hash-identity.js";
import { reportDiagnostic, reportWarning } from "./diagnostics.js";
import { endingName, resolveEffectiveEolFromCounts, terminatorKindsUsed } from "./eol-config.js";
import { formatReadWarning } from "./domain-errors.js";
import type { LineEndingCounts } from "./edit-diff.js";
import { visibleLineTotal, walkLines } from "./file-content/line-walker.js";
import type { SpanProvider } from "./read-expansion/provider-contract.js";
import type { OutlineFoldRange } from "./hashline/resolve.js";

/**
 * Gaps between served single-line outline windows: the 1-based closed line intervals no outline
 * row covers. The edit seam refuses a multi-line replacement whose strict interior covers one of
 * these lines while it is still unserved (tranche 3 fold-gate), so an outline fold can never be
 * silently erased. Sorted ascending; empty when every served line is adjacent.
 */
function outlineFoldRanges(servedLines: readonly number[]): OutlineFoldRange[] {
  const folds: OutlineFoldRange[] = [];
  for (let i = 1; i < servedLines.length; i++) {
    const startLine = servedLines[i - 1]! + 1;
    const endLine = servedLines[i]! - 1;
    if (startLine <= endLine) folds.push({ startLine, endLine });
  }
  return folds;
}

function outlineFoldMarkerWindows(
  windows: readonly { readonly offset: number; readonly limit: number }[] | undefined,
): boolean {
  return (
    windows !== undefined &&
    windows.length > 1 &&
    windows.every(
      (window, index) =>
        window.limit === 1 && (index === 0 || window.offset > windows[index - 1]!.offset),
    )
  );
}

import type { OutlineSymbol } from "./read-expansion/ast-provider.js";
import {
  formatOutlineRowDescription,
  formatOutlineRowHeader,
} from "./read-expansion/outline-row-header.js";
import {
  selectionRangeNote,
  type SelectionRangeNote,
} from "./read-expansion/selection-range-note.js";
import { needsTextForAnchorWindows, noteWanted, planRead, type ReadPlan } from "./read-plan.js";
import { recordProviderFailure } from "./read-expansion/audit.js";
import {
  resolveSelectionRangeMode,
  resolveSelectionRangeModeWithSource,
} from "./selection-range-config.js";
/** Re-exported so callers that import the preview formatter through this module keep working. */
export { fmtReadPreview } from "./file-content/preview.js";

const R_DESC = loadP("../prompts/read.md");
const R_SNIPPET = loadP("../prompts/read-snippet.md");

function readGuide(): string[] {
  return loadGuide("../prompts/read-guidelines.md");
}

const OUTLINE_MODE_DESCRIPTION = `Render mode: "served" (default) returns each line as a ${HASH_LEN}-char anchor plus content; "verbatim" returns plain text with no anchor prefix; "outline" serves only symbol declaration lines as anchors for orientation in a large file, then read the target window (caller windows are ignored).`;
const readOffsetWindowSchema = Type.Object(
  {
    offset: Type.Optional(
      Type.Integer({ minimum: 1, description: "Start line number (1-indexed). Defaults to 1." }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: `Number of lines to read. Defaults to ${DEFAULT_WINDOW_LIMIT} when \`offset\` is given.`,
      }),
    ),
  },
  { additionalProperties: false },
);

const readAnchorWindowSchema = Type.Object(
  {
    around_anchor: Type.String({
      minLength: HASH_LEN,
      maxLength: HASH_LEN,
      description: `A ${HASH_LEN}-character anchor this session served (e.g. "a1b2", not a symbol name): the window centres on its line.`,
    }),
    radius: Type.Optional(
      Type.Integer({
        minimum: 1,
        default: DEFAULT_ANCHOR_RADIUS,
        description: `Lines before and after the anchor (positive integer >= 1, default ${DEFAULT_ANCHOR_RADIUS}).`,
      }),
    ),
  },
  { additionalProperties: false },
);

/** Disjoint by each member's `additionalProperties: false`: each rejects the other's keys. */
const readWindowSchema = Type.Union([readAnchorWindowSchema, readOffsetWindowSchema]);

// Ref: docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md
export const readToolSchema = Type.Object({
  file: Type.String({
    minLength: 1,
    description: "Path to the file to read (relative or absolute).",
  }),
  windows: Type.Optional(
    Type.Array(readWindowSchema, {
      description: `One or more line ranges in this file, each either { offset, limit } or { around_anchor, radius }; at most ${MAX_READ_WINDOWS} in the default \`served\` mode, where every window's rows are served so anchors from all of them work in a single \`edit\`; ignored in outline mode, which serves only symbol declaration lines`,
    }),
  ),
  mode: Type.Optional(
    StringEnum(["served", "verbatim", "outline"] as const, {
      description: OUTLINE_MODE_DESCRIPTION,
    }),
  ),
});

// Ref: docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md
// Ref: docs/.archive_adrs/0040-read-payload-single-shape.md
type ReadRenderWindowTarget = {
  offset?: number;
  limit?: number;
  around_anchor?: string;
  radius?: number;
};
type ReadRenderArgs = {
  file?: string;
  path?: string;
  windows?: ReadonlyArray<ReadRenderWindowTarget>;
  mode?: string;
  /** Retired outer shape (docs/.archive_adrs/0040-read-payload-single-shape.md): history tolerance only, never produced anymore. */
  files?: ReadonlyArray<{ file?: string }>;
};
/** Project the flat single-file payload onto the builtin renderer's keys (docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md D4/D5).
 * Path is the call's own `file`, falling back through recorded-history shapes for rendering
 * only. A range is derived only from exactly one simple `{ offset, limit }` window; anything
 * else (multi-window, `around_anchor`) leaves the range absent rather than fabricating one.
 * A multi-window call additionally reports its window count, which the caller appends to the
 * call line. The result is a new object — `context.args` is never mutated. */
function projectReadRenderArgs(args: ReadRenderArgs | undefined): {
  path: string | undefined;
  offset?: number;
  limit?: number;
  windowsCount?: number;
} {
  const windowCount = args?.windows?.length ?? 0;
  const only = windowCount === 1 ? args!.windows![0] : undefined;
  const ranged =
    typeof only?.offset === "number" && typeof only?.limit === "number" ? only : undefined;
  return {
    path: args?.file ?? args?.path ?? args?.files?.[0]?.file,
    ...(ranged !== undefined ? { offset: ranged.offset, limit: ranged.limit } : {}),
    ...(windowCount >= 2 ? { windowsCount: windowCount } : {}),
  };
}

interface PreparedTarget {
  /** The path the caller named: the page header is the only chrome, and it names the file with this. */
  file: string;
  mode: RenderMode;
  plan: WindowPlan;
  prepared: PrepareResult;
  /** The page's truncation, or `undefined` when the file rendered no page at all. */
  truncation?: TruncationResult;
  nextOffset?: number;
  snapshotId?: string | undefined;
  /** Precomputed snapshot cache key for this page's content (#453), computed at most once. */
  snapshotHashCache?: string;
  fullTextPromise?: Promise<string>;
  /** Whether `adoptStatSnapshotFor` committed this entry's stat adoption (#453 round-1 P2): only then may the stat hash key its descriptor/anchor recording. */
  statAdoptionCommitted?: boolean;
  /** The finished selection-range clause this page's header carries, absent when it has none. */
  noteClause?: string;
  /**
   * The trailing read warning this page discloses: the file's mixed-EOL counts and the EOL the next
   * write will apply. Chrome, never a served row, not counted in `N lines total`.
   */
  readWarning?: string;
}

/**
 * Full text on demand (#454 round-2/3): a window-only page above the retention ceiling holds only
 * its window spans, so the rare whole-file fallback re-reads through the streaming load. The
 * fast path gated on no-BOM/no-CR, so the raw decode here equals the normalized text. The re-read
 * is verified fail-closed against the page (stat identity + split line count): a non-text or
 * mismatched re-read throws instead of substituting the synthetic window text as the whole file.
 */
async function fullTextOfAsync(entry: PreparedTarget): Promise<string> {
  const prepared = entry.prepared;
  if (prepared.windowDecodedOnly !== true) return prepared.normalized;
  if (prepared.rawBytes !== undefined) return decodeUtf8RawBytes(prepared.rawBytes).text;
  entry.fullTextPromise ??= (async (): Promise<string> => {
    const loaded = await loadFileKindAndText(prepared.absolutePath);
    if (loaded.kind !== "text") {
      throw new DomainError("E_INTERNAL_INVARIANT", {
        message: `Whole-file re-read of ${prepared.absolutePath} returned ${loaded.kind} for a window-decoded page; refusing to substitute its synthetic window text.`,
      });
    }
    if (
      loaded.stats !== undefined &&
      prepared.stats !== undefined &&
      statKeyOf(loaded.stats) !== statKeyOf(prepared.stats)
    ) {
      throw new DomainError("E_INTERNAL_INVARIANT", {
        message: `Whole-file re-read of ${prepared.absolutePath} does not match the stat identity of its window-decoded page; refusing to substitute its synthetic window text.`,
      });
    }
    const splitCount = walkLines(loaded.text).total;
    if (splitCount !== prepared.lineTotals.split) {
      throw new DomainError("E_INTERNAL_INVARIANT", {
        message: `Whole-file re-read of ${prepared.absolutePath} has ${splitCount} lines, expected ${prepared.lineTotals.split} from its window-decoded page; refusing to substitute its synthetic window text.`,
      });
    }
    return loaded.text;
  })();
  return entry.fullTextPromise;
}

/** The one snapshot hash for a prepared page's content (#453): the stat hash only after a committed stat adoption; a failed/unmatched adoption keys on the content hash so enrolled hashes never land under a stale stat snapshot key. */
async function preparedSnapshotHash(entry: PreparedTarget): Promise<string> {
  if (entry.snapshotHashCache !== undefined) return entry.snapshotHashCache;
  const adopted = entry.prepared.statAdoption;
  // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md — the stat snapshot hash keys this entry only after adoption committed; undefined/false commitment keys on the decoded content hash (#453 round-2).
  entry.snapshotHashCache =
    adopted !== undefined && entry.statAdoptionCommitted === true
      ? adopted.snapshotHash
      : snapshotHashFor(await fullTextOfAsync(entry));
  return entry.snapshotHashCache;
}

/** The checksum component of `preparedSnapshotHash(entry)` — the epoch suffix `fileSnap` reports. */
async function preparedChecksum(entry: PreparedTarget): Promise<string> {
  const hash = await preparedSnapshotHash(entry);
  return parseEpoch(hash)?.checksum ?? hash;
}

/** The `E_UNSUPPORTED_FILE` a non-text file owes, shaped exactly like the single-file read's. */
function unsupportedFile(target: AdmittedRequest, prepared: PrepareResult): DomainError {
  if (prepared.kind === "directory") {
    return new DomainError("E_UNSUPPORTED_FILE", { path: target.file, kind: "directory" });
  }
  if (prepared.kind === "binary") {
    return new DomainError("E_UNSUPPORTED_FILE", {
      path: target.file,
      kind: "binary",
      ...(prepared.description !== undefined ? { description: prepared.description } : {}),
    });
  }
  return new DomainError("E_UNSUPPORTED_FILE", { path: target.file, kind: "image" });
}

/** A file the read could not prepare at all (missing, unreadable, over budget, not text). */
interface FailedTarget {
  file: string;
  /** The refusal text: a `DomainError`'s own message, or `file: message` for a foreign throw. */
  message: string;
}

/** One entry of the result, in request order: a rendered file, or the failure that replaced it. */
type FileResult = PreparedTarget | FailedTarget;

function isPrepared(result: FileResult): result is PreparedTarget {
  return "prepared" in result;
}

/** An image block the builtin read owns: this repo routes it, never decodes it. */
interface DelegatedImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/** One entry of the call's `content` array: rendered text, or a routed image block. */
type RoutedContent = { type: "text"; text: string } | DelegatedImageBlock;

/**
 * What a programmatic caller such as a codemode script receives, mirroring the builtin read: the
 * text for a text read, or the image block with the text that accompanies it as `note`. The host
 * hands a script `structuredContent` only for a tool that declares `outputSchema`, and the text
 * blocks otherwise, which loses the image.
 * The shape mirrors the builtin read; re-check it whenever the pi dev host moves.
 */
const readOutputSchema = Type.Union([
  Type.String(),
  Type.Object({
    type: Type.Literal("image"),
    data: Type.String(),
    mimeType: Type.String(),
    note: Type.String(),
  }),
]);

/**
 * Spread into the definition: the pinned pi dev host predates the typed field. Drop the
 * indirection once the devDependency moves to a host that declares `outputSchema`.
 */
const readOutputContract = { outputSchema: readOutputSchema };

function withReadOutput<T extends { content: readonly RoutedContent[] }>(
  result: T,
): T & { structuredContent: Static<typeof readOutputSchema> } {
  const text = result.content.find((block) => block.type === "text")?.text ?? "";
  const image = result.content.find((block) => block.type === "image");
  return {
    ...result,
    structuredContent: image
      ? { type: "image", data: image.data, mimeType: image.mimeType, note: text }
      : text,
  };
}

/** One target's outcome in request order: a rendered file (or its refusal), or routed image blocks. */
type OrderedOutcome =
  | { kind: "file"; entry: FileResult }
  | { kind: "image"; blocks: RoutedContent[] };
/**
 * The page header names the range this read actually rendered (#149, read-chrome): the shown
 * range, the file's total, and — when the byte budget cut the page — where it stopped. A page
 * covering the whole file states the count alone, because a range would only restate it.
 */
function fileHeader(entry: PreparedTarget): string {
  const shown = entry.prepared.shownRange;
  return formatPageHeader({
    file: entry.file,
    totalLines: entry.prepared.lineTotals.visible,
    ...(shown !== undefined ? { shownRange: shown } : {}),
    ...(entry.mode === "served" ? {} : { mode: entry.mode }),
    ...(entry.truncation?.truncatedBy === "bytes" && shown !== undefined
      ? { stoppedAtBytes: entry.truncation.maxBytes }
      : {}),
    ...(entry.noteClause !== undefined ? { clause: entry.noteClause } : {}),
  });
}

/**
 * The trailing warning a mixed-EOL page owes, or `undefined` when the raw bytes spell one kind or
 * none. It resolves the same effective EOL the next write will use, so the disclosure and the write
 * cannot disagree.
 */
function readWarningFor(counts: LineEndingCounts | undefined, cwd: string): string | undefined {
  if (counts === undefined || terminatorKindsUsed(counts) < 2) return undefined;
  const effective = resolveEffectiveEolFromCounts(counts, cwd, (reason) =>
    reportWarning("read", reason),
  );
  return formatReadWarning("W_MIXED_EOL", {
    ...counts,
    target: endingName(effective.value),
    source: effective.source,
  });
}

/** One prepared file's section: its header, inline warnings, then its rows, then any read warning. */
function preparedSection(entry: PreparedTarget): string {
  const lead = fileHeader(entry);
  const tail = entry.readWarning === undefined ? "" : `\n\n${entry.readWarning}`;
  if (entry.plan.omittedAll) return `${lead}\n${entry.plan.warnings.join("\n")}${tail}`;
  if (entry.plan.warnings.length === 0) return `${lead}\n${entry.prepared.preview}${tail}`;
  return `${lead}\n${entry.plan.warnings.join("\n")}\n\n${entry.prepared.preview}${tail}`;
}

/** One file's section: its rows when it prepared, its refusal when it did not. */
function sectionText(entry: FileResult): string {
  return isPrepared(entry) ? preparedSection(entry) : entry.message;
}

/**
 * The call's `content` array when an image is present: consecutive text sections stay joined as
 * one text block, and the builtin's own note-plus-image blocks land in request order between them.
 */
function routedContent(ordered: OrderedOutcome[]): RoutedContent[] {
  const blocks: RoutedContent[] = [];
  let pending: string[] = [];
  const flush = (): void => {
    if (pending.length > 0) {
      blocks.push({ type: "text", text: pending.join("\n\n") });
      pending = [];
    }
  };
  for (const outcome of ordered) {
    if (outcome.kind === "image") {
      flush();
      blocks.push(...outcome.blocks);
      continue;
    }
    pending.push(sectionText(outcome.entry));
  }
  flush();
  return blocks;
}
/** One file's rows for the served-state channels: nothing when the file rendered no page. */
function servedRowsOf(entry: PreparedTarget): ServedRow[] {
  return entry.plan.omittedAll ? [] : entry.prepared.served;
}

/**
 * The whole file's anchors for a content-hash materialization (docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md).
 *
 * A stat-adopted page resolved only the anchors it served, so an entry that must fall back to content
 * hashing re-derives the rest through the usual cache path. That is the rare race — its snapshot lost
 * to a concurrent vacuum or re-stamp between the lookup and the adoption — never the common read.
 */
async function fullHashesFor(
  entry: PreparedTarget,
  store: HashStore | undefined,
): Promise<string[]> {
  const prepared = entry.prepared;
  if (prepared.fileHashes.length === prepared.lineTotals.split) return prepared.fileHashes;
  const hashStore = store ?? (await loadHashStore());
  return defaultHashIdentity.hashesFor(await fullTextOfAsync(entry), {
    path: prepared.absolutePath,
    persist: false,
    snapshotIO: snapshotIOFor(hashStore),
    snapshotHash: await preparedSnapshotHash(entry),
    ...(prepared.lines !== undefined ? { lines: prepared.lines } : {}),
  });
}

/** One page's prepare outcome: the builtin routes an image, everything else assembles an entry. */
type ReadPageOutcome =
  | { readonly kind: "image"; readonly absolutePath: string }
  | { readonly kind: "entry"; readonly entry: PreparedTarget };

function outlineRowsByLine(
  symbols: readonly OutlineSymbol[] | undefined,
): ReadonlyMap<number, OutlineSymbol> | undefined {
  if (symbols === undefined) return undefined;
  const rows = new Map<number, OutlineSymbol>();
  for (const symbol of symbols) if (!rows.has(symbol.line)) rows.set(symbol.line, symbol);
  return rows;
}

interface ReadPageInput {
  readonly request: AdmittedRequest;
  readonly cwd: string;
  readonly plan: ReadPlan;
  readonly note: SelectionRangeNote | undefined;
  readonly outlineRowByLine: ReadonlyMap<number, OutlineSymbol> | undefined;
  readonly store: HashStore | undefined;
  readonly signal: AbortSignal | undefined;
  readonly precomputedSnapshotHash?: string;
  /** The file body already read for the resolver/note (#453 round-2): threaded into `prepareFile` so the page decode binds to the same bytes the precomputed hash was derived from, instead of a second disk read. */
  readonly preloadedFile?: LFile;
}

async function prepareReadPage(input: ReadPageInput): Promise<ReadPageOutcome> {
  const request = input.request;
  const plan = input.plan;
  const windows = plan.windows.windows;
  const outlineRows = input.outlineRowByLine;
  const rowClauses =
    outlineRows !== undefined
      ? windows?.map((window) => {
          const symbol = outlineRows.get(window.offset);
          return symbol === undefined ? undefined : formatOutlineRowDescription(symbol);
        })
      : input.note?.clauses;
  const singleOutlineHeader =
    outlineRows !== undefined && plan.singlePage !== undefined
      ? (() => {
          const symbol = outlineRows.get(plan.singlePage.offset);
          return symbol === undefined ? undefined : formatOutlineRowHeader(symbol);
        })()
      : undefined;
  const foldMarkers =
    plan.mode === "outline" && outlineFoldMarkerWindows(windows) ? true : undefined;
  const prepared = await prepareFile(request.file, input.cwd, {
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(plan.singlePage !== undefined
      ? { offset: plan.singlePage.offset, limit: plan.singlePage.limit }
      : windows !== undefined
        ? { windows }
        : {}),
    maxLines: SERVED_MAX_LINES,
    ...(windows !== undefined && windows.length > 1 && rowClauses !== undefined
      ? { noteClauses: rowClauses }
      : {}),
    ...(windows !== undefined && windows.length > 1 && foldMarkers !== undefined
      ? { foldMarkers: true }
      : {}),
    ...(singleOutlineHeader !== undefined ? { leadingHeader: singleOutlineHeader } : {}),
    ...(plan.mode !== "verbatim" && input.store !== undefined ? { store: input.store } : {}),
    noPersist: true,
    render: plan.mode === "verbatim" ? "verbatim" : "served",
    ...(plan.derivedOutlineWindows ? { derivedWindows: true } : {}),
    ...(input.precomputedSnapshotHash !== undefined
      ? { precomputedSnapshotHash: input.precomputedSnapshotHash }
      : {}),
    ...(input.preloadedFile !== undefined ? { preloadedFile: input.preloadedFile } : {}),
  });
  if (prepared.kind === "image") return { kind: "image", absolutePath: prepared.absolutePath };
  if (prepared.kind !== "text") throw unsupportedFile(request, prepared);
  const readWarning = readWarningFor(prepared.endingCounts, input.cwd);
  return {
    kind: "entry",
    entry: {
      file: request.file,
      mode: plan.mode,
      plan: plan.windows,
      ...(windows?.length === 1 && input.note?.clauses[0] !== undefined
        ? { noteClause: input.note.clauses[0] }
        : {}),
      prepared,
      ...(prepared.snapshotHash !== undefined && prepared.statAdoption === undefined
        ? { snapshotHashCache: prepared.snapshotHash }
        : {}),
      ...(readWarning !== undefined ? { readWarning } : {}),
      ...(plan.windows.omittedAll
        ? {}
        : {
            ...(prepared.truncation !== undefined ? { truncation: prepared.truncation } : {}),
            ...(prepared.nextOffset !== undefined ? { nextOffset: prepared.nextOffset } : {}),
          }),
    },
  };
}

/**
 * The span provider is optional: without one no expansion happens, and a provider that answers
 * `null` leaves the read exactly as it would be without it.
 */
export function regRead(pi: ExtensionAPI, options?: { spanProvider?: SpanProvider }): void {
  const spanProvider = options?.spanProvider;
  pi.on?.("session_start", (_event, ctx) => {
    if (ctx.cwd === undefined || resolveSelectionRangeMode(ctx.cwd) === "off") return;
    void spanProvider?.prefetch?.(ctx.cwd);
  });
  const readCallBases = new WeakMap<Component, Component>();
  const builtinReadDef = createReadToolDefinition("");
  const builtinRenderCall = builtinReadDef.renderCall as any;
  const builtinRenderResult = builtinReadDef.renderResult as any;
  pi.registerTool(
    scopedTool({
      name: "read",
      label: "Read",
      description: R_DESC,
      promptSnippet: R_SNIPPET,
      promptGuidelines: readGuide(),
      renderCall: (args: ReadRenderArgs, theme, context) => {
        const projected = projectReadRenderArgs(args);
        const lastComponent = context.lastComponent;
        const call: Component = builtinRenderCall({ ...args, ...projected }, theme, {
          ...context,
          lastComponent: lastComponent
            ? (readCallBases.get(lastComponent) ?? lastComponent)
            : lastComponent,
        });
        // Ref: docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md
        if (projected.windowsCount === undefined) return call;
        const suffix = ` (${projected.windowsCount} windows)`;
        const suffixWidth = visibleWidth(suffix);
        const wrapped: Component = {
          invalidate: () => call.invalidate(),
          render: (width: number): string[] => {
            if (width <= 0) return [];
            if (width <= suffixWidth) return [truncateToWidth(suffix.trimStart(), width)];
            const budget = width - suffixWidth;
            return call
              .render(budget)
              .map((line, index) => truncateToWidth(line, budget) + (index === 0 ? suffix : ""));
          },
        };
        readCallBases.set(wrapped, call);
        return wrapped;
      },
      renderResult: (result, options, theme, context) => {
        // SAFETY: renderers receive raw call args, not the validated payload, so `context.args` may
        // SAFETY: carry a retired shape that `Static<TParams>` does not model; the projection keys on
        // SAFETY: `file`/`path`/`windows`/`files`, so history still renders (docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md D5).
        const args = context.args as ReadRenderArgs;
        return builtinRenderResult(result, options, theme, {
          ...context,
          args: { ...args, ...projectReadRenderArgs(args) },
        });
      },
      parameters: readToolSchema,
      ...readOutputContract,
      prepareArguments: (args: unknown) => {
        try {
          const prepared = normalizeReadPayload(args as RawReadParams);
          guardWindowsArray(prepared);
          // SAFETY: `normalizeReadPayload` emits the admitted schema shape (legacy aliases folded, windows guarded).
          // SAFETY: TypeScript cannot express that relation; pi validates the returned value against `readToolSchema` next.
          return prepared as unknown as Static<typeof readToolSchema>;
        } catch (error) {
          throw withPayloadSubject(error, "read");
        }
      },

      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        try {
          const request = admitReadRequest(params as RawReadParams);
          const cwd = ctx.cwd as string;
          const sessionCtx = ctx as { sessionManager?: { getSessionId(): string } };
          abortIf(signal);
          // Ref: docs/spec/search-and-read-evolution.md
          const needsStore =
            request.mode !== "verbatim" ||
            request.windows?.some((window) => window.kind === "anchor") === true;
          const store = needsStore ? await loadHashStore() : undefined;
          const ordered: OrderedOutcome[] = [];
          let builtinImageRead: ReturnType<typeof createReadTool> | undefined;
          const readImageViaBuiltin = async (absolutePath: string) => {
            builtinImageRead ??= createReadTool(cwd);
            return builtinImageRead.execute(_toolCallId, { path: absolutePath }, signal);
          };
          const maxLines = SERVED_MAX_LINES;
          abortIf(signal);
          const mode = request.mode;
          // Ref: docs/adr/0016-outline-mode-point-anchors.md
          const outlineOf = (
            spanProvider as
              | { outline?: (file: string) => Promise<readonly OutlineSymbol[]> }
              | undefined
          )?.outline;
          const outlineSymbols =
            mode === "outline" ? ((await outlineOf?.(toCwd(request.file, cwd))) ?? []) : undefined;
          const cap = mode !== "verbatim" ? { maxLines } : {};
          let preloaded: LFile | undefined = needsTextForAnchorWindows(request)
            ? await loadFileKindAndText(toCwd(request.file, cwd), {
                ...cap,
                displayPath: request.file,
              })
            : undefined;
          let resolvedText: NormText | undefined;
          if (preloaded !== undefined && preloaded.kind === "text") {
            resolvedText = await decodeNormText(request.file, cwd, {
              ...(signal !== undefined ? { signal } : {}),
              ...cap,
              preloadedFile: preloaded,
            });
          }
          let resolver: AnchorResolver | undefined;
          let preloadedSnapshotHash: string | undefined;
          if (store !== undefined && resolvedText !== undefined) {
            preloadedSnapshotHash = snapshotHashFor(resolvedText.normalized);
            resolver = {
              sessionKey: sessionFromContext(sessionCtx, resolvedText.absolutePath).sessionKey,
              absolutePath: resolvedText.absolutePath,
              normalized: resolvedText.normalized,
              store,
              snapshotHash: preloadedSnapshotHash,
            };
          }
          const plan = planRead({
            request,
            outlineSymbols,
            resolver,
            providerAvailable: spanProvider !== undefined,
          });
          const noteMode = plan.noteApplies
            ? resolveSelectionRangeModeWithSource(cwd, (reason) =>
                reportWarning("read-expansion", reason),
              )
            : undefined;
          const wantsNote = mode !== "outline" && noteWanted(plan, noteMode);
          if (wantsNote) {
            preloaded ??= await loadFileKindAndText(toCwd(request.file, cwd), {
              ...cap,
              displayPath: request.file,
            });
            if (preloaded.kind === "text") {
              resolvedText ??= await decodeNormText(request.file, cwd, {
                ...(signal !== undefined ? { signal } : {}),
                ...cap,
                preloadedFile: preloaded,
              });
            }
          }
          const note =
            wantsNote && resolvedText !== undefined
              ? await selectionRangeNote({
                  file: toCwd(request.file, cwd),
                  windows: plan.windows.windows,
                  totalLines: visibleLineTotal(
                    resolvedText.normalized,
                    resolvedText.lineCount ??
                      resolvedText.lines?.length ??
                      walkLines(resolvedText.normalized).total,
                  ),
                  provider: spanProvider,
                  enabled: true,
                })
              : undefined;
          if (note?.failure !== undefined && noteMode !== undefined) {
            recordProviderFailure(
              {
                file: request.file,
                mode,
                source: note.failure.source,
                reason: note.failure.reason,
                ...(plan.windows.windows === undefined
                  ? {}
                  : {
                      requested: plan.windows.windows.map((window) => ({
                        startLine: window.offset,
                        endLine: window.offset + window.limit - 1,
                      })),
                    }),
              },
              sessionKeyFor(sessionCtx),
              noteMode.source,
            );
          }
          const page = await prepareReadPage({
            request,
            cwd,
            plan,
            note,
            outlineRowByLine: outlineRowsByLine(outlineSymbols),
            store,
            signal,
            ...(preloadedSnapshotHash !== undefined
              ? { precomputedSnapshotHash: preloadedSnapshotHash }
              : {}),
            ...(preloaded !== undefined ? { preloadedFile: preloaded } : {}),
          });
          if (page.kind === "image") {
            const imageResult = await readImageViaBuiltin(page.absolutePath);
            return "structuredContent" in imageResult && imageResult.structuredContent !== undefined
              ? imageResult
              : withReadOutput(imageResult);
          }
          ordered.push({ kind: "file", entry: page.entry });
          const results: FileResult[] = ordered.flatMap((outcome) =>
            outcome.kind === "file" ? [outcome.entry] : [],
          );
          const preparedFiles = results.filter(isPrepared);
          for (const entry of preparedFiles) {
            if (entry.mode === "verbatim" || entry.plan.omittedAll) continue;
            const adopted = entry.prepared.statAdoption;
            if (adopted !== undefined) {
              // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md — snapshotId is assigned only after adoptStatSnapshotFor commits below, never on speculation.
              continue;
            }
            try {
              entry.snapshotId = (
                await fileSnap(
                  entry.prepared.absolutePath,
                  await preparedChecksum(entry),
                  entry.prepared.stats,
                )
              ).snapshotId;
            } catch {
              entry.snapshotId = undefined;
            }
          }

          const single = results.length === 1 ? preparedFiles[0] : undefined;
          const firstTruncation = preparedFiles.find(
            (entry) => entry.truncation !== undefined,
          )?.truncation;
          const anyTruncated = firstTruncation !== undefined;
          const content: RoutedContent[] = ordered.every((outcome) => outcome.kind === "file")
            ? [{ type: "text", text: results.map(sectionText).join("\n\n") }]
            : routedContent(ordered);
          const metrics = {
            truncated: anyTruncated,
            ...(single?.nextOffset !== undefined ? { next_offset: single.nextOffset } : {}),
          };

          const servedEntries = preparedFiles.filter(
            (entry) => entry.mode !== "verbatim" && !entry.plan.omittedAll,
          );
          if (servedEntries.length === 0) {
            const emptyOutline = preparedFiles.find(
              (entry) => entry.mode === "outline" && entry.plan.omittedAll,
            );
            if (emptyOutline !== undefined) {
              try {
                await sessionFromContext(
                  sessionCtx,
                  emptyOutline.prepared.absolutePath,
                ).recordOutlineFolds([]);
              } catch (error) {
                reportDiagnostic("read", "Failed to clear outline fold record:", error);
              }
            }
            return withReadOutput({
              content,
              details:
                single?.mode === "verbatim"
                  ? {
                      ...(single.truncation !== undefined ? { truncation: single.truncation } : {}),
                      ...(single.nextOffset !== undefined ? { nextOffset: single.nextOffset } : {}),
                      metrics,
                    }
                  : {
                      ...(firstTruncation !== undefined ? { truncation: firstTruncation } : {}),
                      metrics,
                    },
            });
          }

          const sessionKey = sessionFromContext(
            sessionCtx,
            servedEntries[0]!.prepared.absolutePath,
          ).sessionKey;
          // Ref: docs/spec/content-addressed-line-identity-mvcc.md
          const materializedPaths = new Set<string>();
          try {
            // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md
            const unmatched: PreparedTarget[] = [];
            for (const entry of servedEntries) {
              const adopted = entry.prepared.statAdoption;
              const statKey = entry.prepared.statKey;
              if (adopted === undefined || statKey === undefined) {
                unmatched.push(entry);
                continue;
              }
              const committed = await adoptStatSnapshotFor(
                {
                  path: entry.prepared.absolutePath,
                  statKey,
                  snapshotHash: adopted.snapshotHash,
                  ...(adopted.view !== undefined ? { view: adopted.view } : {}),
                },
                { retireLeases: true, leases: { sessionKey, rows: servedRowsOf(entry) } },
              );
              entry.statAdoptionCommitted = committed;
              if (committed) {
                entry.snapshotId = adopted.snapshotId;
                materializedPaths.add(entry.prepared.absolutePath);
              } else {
                delete entry.snapshotHashCache;
                entry.snapshotId = undefined;
                unmatched.push(entry);
              }
            }
            if (unmatched.length > 0) {
              const enrollments = await Promise.all(
                unmatched.map(async (entry) => {
                  const prepared = entry.prepared;
                  const hashes = await fullHashesFor(entry, store);
                  return {
                    descriptor: {
                      path: prepared.absolutePath,
                      snapshotHash: await preparedSnapshotHash(entry),
                      lineCount: prepared.lineTotals.split,
                      hashes,
                      content: await fullTextOfAsync(entry),

                      ...(prepared.lines !== undefined ? { lines: prepared.lines } : {}),
                      ...(prepared.lineIds !== undefined && hashes === prepared.fileHashes
                        ? { lineIds: prepared.lineIds }
                        : {}),
                    },
                    options: {
                      retireLeases: true,
                      leases: { sessionKey, rows: servedRowsOf(entry) },
                      ...(prepared.statKey !== undefined ? { statKey: prepared.statKey } : {}),
                    },
                  };
                }),
              );
              await upsertSnapshotsFor(enrollments);
              for (const enrolled of unmatched)
                materializedPaths.add(enrolled.prepared.absolutePath);
            }
          } catch (error) {
            for (const entry of servedEntries) {
              if (entry.statAdoptionCommitted !== true) entry.snapshotId = undefined;
            }
            reportDiagnostic("read", "Failed to commit read-path snapshot materialization:", error);
          }
          for (const entry of servedEntries) {
            const session = sessionFromContext(sessionCtx, entry.prepared.absolutePath);
            const isFullRead = entry.plan.windows === undefined && entry.truncation === undefined;
            // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — the content hash is computed for partial reads too (reused below, no double compute): `recordEpoch` needs it to RE-GRANT the served rows when its mirror read dropped a corrupt binding (deleting the materialization's leases); when the mirror is intact and the entry is mirror-only, no grant runs, so partial reads never trigger grants beyond repair-on-invalidated.
            const contentHash = await preparedSnapshotHash(entry);
            await session.recordEpoch({
              rows: servedRowsOf(entry),
              lineCount: entry.prepared.lineTotals.visible,
              // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md
              ...(isFullRead ? { fullReadHashes: entry.prepared.fileHashes } : {}),
              contentHash,
              // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — materialization above already granted these leases; recordEpoch binds the mirror with contentHash and must not re-grant (except repair-on-invalidated).
              ...(materializedPaths.has(entry.prepared.absolutePath) ? { mirrorOnly: true } : {}),
              ...(isFullRead && entry.snapshotId !== undefined
                ? { snapshotId: entry.snapshotId }
                : {}),
              isFullRead,
              ...(entry.prepared.retiredHashes !== undefined
                ? { blockedHashes: entry.prepared.retiredHashes }
                : {}),
            });
            const snapshot = contentHash;
            const servedRows = servedRowsOf(entry);
            const slices =
              entry.prepared.windowDecodedOnly === true &&
              entry.prepared.windowLineTexts !== undefined
                ? entry.prepared.windowLineTexts
                : sliceServedLines(
                    entry.prepared.normalized,
                    servedRows.map((row) => row.position + 1),
                  );
            for (const row of servedRows) {
              if (row.hash !== null) {
                recordAnchorLine(
                  sessionKey,
                  entry.prepared.absolutePath,
                  row.hash,
                  row.position + 1,
                  snapshot,
                  slices.get(row.position + 1),
                );
              }
            }
            if (isFullRead) await session.clearDrift();
            if (entry.mode === "outline") {
              const servedLines = servedRowsOf(entry)
                .map((row) => row.position + 1)
                .sort((a, b) => a - b);
              await session.recordOutlineFolds(outlineFoldRanges(servedLines));
            }
            // Ref: docs/spec/search-and-read-evolution.md — #454 round-3: full content derives ONLY for a full-interest observer (a window-only page above the retention ceiling re-reads fail-closed via fullTextOfAsync); slices-only observers receive spanTexts from already-held served lines, so a stat-hit warm read never pays the full re-decode.
            const servedSpans = servedRowsToSpans(entry.prepared.served);
            const observerContent = hasFullContentObservers()
              ? await fullTextOfAsync(entry)
              : undefined;
            const spanTexts =
              observerContent === undefined && hasSlicesContentObservers()
                ? spanTextsForLines(servedSpans, slices)
                : undefined;
            notifyServedSpans({
              filePath: entry.prepared.absolutePath,
              spans: servedSpans,
              source: "read",
              ...(observerContent !== undefined ? { content: observerContent } : {}),
              ...(spanTexts !== undefined ? { spanTexts } : {}),
            });
          }
          return withReadOutput({
            content,
            details: single
              ? {
                  ...(single.truncation !== undefined ? { truncation: single.truncation } : {}),
                  ...(single.snapshotId !== undefined ? { snapshotId: single.snapshotId } : {}),
                  ...(single.nextOffset !== undefined ? { nextOffset: single.nextOffset } : {}),
                  metrics,
                }
              : {
                  ...(firstTruncation !== undefined ? { truncation: firstTruncation } : {}),
                  metrics,
                },
          });
        } catch (error) {
          throw withPayloadSubject(error, "read");
        }
      },
    }),
  );
}
