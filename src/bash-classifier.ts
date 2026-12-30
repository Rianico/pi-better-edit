/**
 * Public entry for AST-guarded bash classification (ADR-0006).
 *
 * The pure segment parser, view/search shapes, and slice algebra live in the
 * leaf `bash-conversion/segment.ts`; the conversion guard chain lives in
 * `bash-conversion/decide.ts` and imports only that leaf. This module is the
 * one-way top of the DAG (leaf <- decide <- classifier): it re-exports the
 * leaf so existing importers keep their entry point, and it delegates
 * `classifyBashCommand` to `decide`. Zero filesystem access here or in the
 * leaf — disk byte-verification stays in the lifecycle layer.
 */

// Ref: docs/.archive_adrs/0033-bash-view-interception.md
import { decide, type LocatedBox } from "./bash-conversion/decide.js";

export {
  applySliceOps,
  applyViewOps,
  BASH_VIEW_MAX_CHAIN_SEGMENTS,
  BASH_VIEW_MAX_PIPELINE_STAGES,
  isContentOp,
  isSliceOp,
} from "./bash-conversion/segment.js";
export type {
  BashClass,
  BashFilesList,
  BashMultiSearch,
  BashMultiView,
  BashRecursiveSearch,
  BashSearch,
  BashSearchContext,
  BashView,
  CompoundSegment,
  ContentLine,
  DisplayTransform,
  ViewOp,
} from "./bash-conversion/segment.js";

export function classifyBashCommand(
  command: string,
): import("./bash-conversion/segment.js").BashClass {
  return decide(command, {});
}

/**
 * [spec §3.3] The pure `tool_call` rewrite: inject the line-number flag immediately after the
 * search program name — before any `--` separator, so `grep -- -pat f` becomes
 * `grep -n -- -pat f` — and return the command byte-identically unchanged for everything the
 * allowlist does not admit (a denied flag, a non-search command, or an already numbered
 * search). WHY no pipeline rewrite (item 9): a search-led pipeline is served from the
 * model's own command's output — an unnumbered source is translated into a `keep` filter and
 * a numbered one composes with nothing — so injecting `-n` would change what a downstream
 * content filter sees. Zero filesystem access: the rewrite is decided from the AST alone, and
 * the `tool_result` side re-parses the mutated command instead of sharing state with this hook.
 */
export function withSearchLineNumbers(command: string): string {
  const located: LocatedBox = {};
  const classification = decide(command, located);
  if (
    classification.kind !== "pureSearch" &&
    classification.kind !== "pureMultiSearch" &&
    classification.kind !== "pureRecursiveSearch" &&
    classification.kind !== "pureCompound"
  ) {
    return command;
  }
  let rewritten = command;
  const injections = [...(located.searchNameEnds ?? [])]
    .filter((injection) => !injection.lineNumbered)
    .sort((a, b) => b.end - a.end);
  for (const { end, program } of injections) {
    const flag = program === "rg" ? "--line-number" : "-n";
    rewritten = `${rewritten.slice(0, end)} ${flag}${rewritten.slice(end)}`;
  }
  return rewritten;
}
