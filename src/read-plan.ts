/**
 * The read's planning seam: an admitted request plus the outline provider's answer become one
 * `ReadPlan` — the derived outline windows, the window plan, the single page `prepareFile` may
 * receive, and whether the selection-range note applies. Pure: no file I/O, no store access, no
 * provider call, no audit write, no rendering, so every decision is testable without a session.
 *
 * Ref: docs/adr/0016-outline-mode-point-anchors.md
 */
import type { OutlineSymbol } from "./read-expansion/provider-contract.js";
import type { OutlineFoldRange } from "./hashline/resolve.js";
import {
  OUTLINE_IGNORED_WINDOWS_WARNING,
  planWindows,
  type AdmittedRequest,
  type AnchorResolver,
  type RenderMode,
  type WindowPlan,
} from "./file-content/admission.js";

/** A 1-indexed line window, structurally the shape `prepareFile` and `planWindows` both take. */
interface PointWindow {
  readonly offset: number;
  readonly limit: number;
}

export interface ReadPlanInput {
  readonly request: AdmittedRequest;
  /** Symbols the outline provider answered; only meaningful when mode is "outline". */
  readonly outlineSymbols?: readonly OutlineSymbol[] | undefined;
  /** The identity seam for anchor windows, when the caller could resolve the text. */
  readonly resolver?: AnchorResolver | undefined;
  /** Whether a span provider exists at all — the note gate's first condition. */
  readonly providerAvailable: boolean;
}

export interface ReadPlan {
  readonly mode: RenderMode;
  /** The declaration-line windows an outline request derives (deduped, ascending). */
  readonly outlineWindows?: readonly PointWindow[] | undefined;
  /** True exactly when the plan came from the outline derivation (prepareFile's `derivedWindows`). */
  readonly derivedOutlineWindows: boolean;
  readonly windows: WindowPlan;
  /** The one simple window `prepareFile` receives as `{ offset, limit }`, or undefined. */
  readonly singlePage?: PointWindow | undefined;
  /** A provider exists and the plan carries at least one window: resolve the rung, then ask. */
  readonly noteApplies: boolean;
}

export function needsTextForAnchorWindows(request: AdmittedRequest): boolean {
  return (
    request.mode !== "outline" &&
    request.windows?.some((window) => window.kind === "anchor") === true
  );
}

/**
 * Gaps between served single-line outline windows: the 1-based closed line intervals no outline
 * row covers. The edit seam refuses a multi-line replacement whose strict interior covers one of
 * these lines while it is still unserved (tranche 3 fold-gate), so an outline fold can never be
 * silently erased. Sorted ascending; empty when every served line is adjacent.
 */
export function outlineFoldRanges(servedLines: readonly number[]): OutlineFoldRange[] {
  const folds: OutlineFoldRange[] = [];
  for (let i = 1; i < servedLines.length; i++) {
    const startLine = servedLines[i - 1]! + 1;
    const endLine = servedLines[i]! - 1;
    if (startLine <= endLine) folds.push({ startLine, endLine });
  }
  return folds;
}

export function outlineFoldMarkerWindows(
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
function outlineWindowsOf(symbols: readonly OutlineSymbol[] | undefined): PointWindow[] {
  const lines = [
    ...new Set(
      (symbols ?? [])
        .map((symbol) => symbol.line)
        .filter((line) => Number.isInteger(line) && line >= 1),
    ),
  ].sort((a, b) => a - b);
  return lines.map((line) => ({ offset: line, limit: 1 }));
}

function windowPlanFor(
  request: AdmittedRequest,
  resolver: AnchorResolver | undefined,
  outlineWindows: readonly PointWindow[] | undefined,
): WindowPlan {
  if (outlineWindows === undefined) return planWindows(request, resolver);
  return {
    windows: outlineWindows.map(({ offset, limit }) => ({ offset, limit })),
    warnings: [
      ...(request.windows !== undefined && request.windows.length > 0
        ? [OUTLINE_IGNORED_WINDOWS_WARNING]
        : []),
      ...(outlineWindows.length === 0 ? ["[No symbols found.]"] : []),
    ],
    omittedAll: outlineWindows.length === 0,
  };
}

function singlePageOf(
  outlineWindows: readonly PointWindow[] | undefined,
  request: AdmittedRequest,
): PointWindow | undefined {
  if (outlineWindows !== undefined) {
    return outlineWindows.length === 1 ? outlineWindows[0] : undefined;
  }
  const requested = request.windows;
  const only = requested?.length === 1 ? requested[0] : undefined;
  return only?.kind === "offset" ? { offset: only.offset, limit: only.limit } : undefined;
}

export function planRead(input: ReadPlanInput): ReadPlan {
  const request = input.request;
  const outlineWindows =
    request.mode === "outline" ? outlineWindowsOf(input.outlineSymbols) : undefined;
  const windows = windowPlanFor(request, input.resolver, outlineWindows);
  const singlePage = singlePageOf(outlineWindows, request);
  return {
    mode: request.mode,
    ...(outlineWindows === undefined ? {} : { outlineWindows }),
    derivedOutlineWindows: outlineWindows !== undefined,
    windows,
    ...(singlePage === undefined ? {} : { singlePage }),
    noteApplies:
      input.providerAvailable && windows.windows !== undefined && windows.windows.length > 0,
  };
}

export function noteWanted(
  plan: ReadPlan,
  rung: { readonly value: "on" | "off" } | undefined,
): boolean {
  return plan.noteApplies && rung?.value === "on";
}
