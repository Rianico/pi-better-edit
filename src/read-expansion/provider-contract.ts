/**
 * The provider contract — every interface a boundary provider must satisfy.
 * WHY its own module: the providers outlive the expansion decision layer, which is due for deletion, so
 * a provider importing its shapes from there would stop compiling the day it goes. This module is the
 * one definition site for the enclosing-chain answer, the decline, the window, and the line range.
 * A provider answers "what encloses this window's first line" and nothing else — innermost first. It
 * does not render chrome, and it does not know what the answer is used for.
 * WHY `EnclosingSpan` stays internal: it is an answer detail, not part of what a provider author
 * implements — `SpanProvider` is. Exporting it would let callers depend on a shape the seam must stay
 * free to reshape. `EnclosingChain` is the exported answer: the chain of spans, innermost first.
 */
import type { SpanKind } from "./span-kind.js";

/** Where a boundary came from. `lsp` is optional enrichment; it never widens on its own. */
export type SpanSource = "ast" | "md" | "text" | "lsp";

/** A structural block the provider answered, in 1-indexed inclusive line terms. */
interface EnclosingSpan {
  start: number;
  end: number;
  kind: SpanKind;
  name: string;
  source: SpanSource;
}

/** An admitted offset window, in the reader's 1-indexed terms. */
export interface OffsetWindow {
  offset: number;
  limit: number;
}

/** The window shape the seam accepts: admitted offset windows only; `read` resolves anchor windows to offsets through admission before any provider is called. */
export type SpanWindow = OffsetWindow;

/**
 * Runtime admission check for an offset window. `SpanWindow` is narrowed to `OffsetWindow` at the
 * type level (`read` resolves anchor windows through admission), but a provider can still be
 * called directly with an anchor-shaped, keyless, or non-finite window; every provider must
 * decline those fail-closed instead of computing spans from `undefined`/`NaN` arithmetic.
 */
export function isOffsetWindow(window: SpanWindow): window is OffsetWindow {
  return (
    typeof window?.offset === "number" &&
    Number.isFinite(window.offset) &&
    typeof window?.limit === "number" &&
    Number.isFinite(window.limit)
  );
}

/**
 * Optional caller-supplied context for one lookup. `resolvedText` is the read path's already-
 * decoded, normalized file text (BOM stripped, CRLF/CR folded to LF): a provider that would
 * otherwise re-read the file whole reuses it instead. Absent means the provider reads as before.
 */
export interface SpanContext {
  readonly resolvedText?: string;
}

/**
 * The boundary provider seam. A provider may answer synchronously now and asynchronously once a
 * grammar has to be fetched, so the read path always awaits it. `around_anchor` windows reach the
 * provider already resolved to an offset window by `read` admission.
 */
export interface SpanProvider {
  enclosingChain(
    file: string,
    window: SpanWindow,
    context?: SpanContext,
  ): ChainAnswer | Promise<ChainAnswer>;
  readonly runtimeAbsent?: boolean;
  /** Start grammar fetches off the read path; session_start calls this without awaiting. */
  prefetch?: (cwd?: string) => void | Promise<void>;
}

/** The outline kind set: existing span kinds plus the TypeScript `re-export` row. */
export type OutlineKind = SpanKind | "re-export";

/** One enclosing symbol on an outline row's chain, outermost first, decorated. */
export interface OutlineChainLevel {
  readonly name: string;
  readonly kind: OutlineKind;
  readonly startLine: number;
  readonly endLine: number;
  readonly exported: boolean;
}

/**
 * One outline row: its declaration line and decorated span, visibility, and enclosing chain. The
 * declaration line is the scope node's own start row, never the decorated span start, so leading
 * documentation and decorators never move the row and no text beyond the name is pulled. Tranche 2
 * derives point anchors from these raw lines (docs/adr/0013-anchor-identity-derives-from-raw-bytes.md).
 */
export interface OutlineSymbol {
  readonly name: string;
  readonly kind: OutlineKind;
  readonly line: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly exported: boolean;
  readonly chain: readonly OutlineChainLevel[];
  readonly nameCount?: number;
}

/**
 * The outline seam, off the shared `SpanProvider` contract: only the grammar and Markdown
 * providers can answer it, and the other providers must keep compiling unchanged.
 */
export interface OutlineCapableProvider extends SpanProvider {
  outline(file: string): Promise<readonly OutlineSymbol[]>;
}
/** One 1-indexed inclusive line range. */
export interface LineRange {
  startLine: number;
  endLine: number;
}

export const REFUSAL_REASONS = [
  "above_trigger",
  "past_eof",
  "not_text",
  "toggle_off",
  "no_provider",
  "boundary_crossing",
  "grammar_unavailable",
  "cold_grammar",
  "runtime_absent",
  "provider_declined",
  "provider_error",
  "invalid_answer",
  "not_superset",
  "over_cap",
] as const;

/** Why an expansion attempt did not widen. */
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** A typed provider refusal: the cause is carried, not inferred from a bare null. */
export interface SpanDecline {
  readonly refusal: RefusalReason;
  /** Grammar language, when the refusal is about one. */
  readonly language?: string;
  /** The full block size for an over-cap refusal. */
  readonly blockSize?: number;
}

/** The chain a provider answers: every enclosing span, innermost first. */
export interface EnclosingChain {
  readonly spans: readonly EnclosingSpan[];
}

/** Every answer a provider may give the seam. */
export type ChainAnswer = EnclosingChain | SpanDecline | null;
