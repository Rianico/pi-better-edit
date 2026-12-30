import type { OutlineChainLevel, OutlineKind, OutlineSymbol } from "./provider-contract.js";
import { HEADER_CHAIN_MAX_LEVELS, sanitizeHeaderName } from "./header-name.js";
import { spanKindLabel, type SpanKind } from "./span-kind.js";

/** The model-facing kind labels for outline rows: `type` for aliases and `re-export` for exports. */
function outlineKindLabel(kind: OutlineKind): string {
  if (kind === "typeAlias") return "type";
  if (kind === "re-export") return "re-export";
  return spanKindLabel(kind as SpanKind);
}

/**
 * Sanitized name per chain level. Both providers reuse one level object for an ancestor across
 * every descendant row (the Markdown stack's `self`, the AST provider's spread ancestors), so a
 * skipped-heavy name is sanitized once per level instead of once per row; the WeakMap entry dies
 * with the level.
 */
const sanitizedNameByLevel = new WeakMap<OutlineChainLevel, string>();

function sanitizedLevelName(level: OutlineChainLevel): string {
  const cached = sanitizedNameByLevel.get(level);
  if (cached !== undefined) return cached;
  const name = sanitizeHeaderName(level.name);
  sanitizedNameByLevel.set(level, name);
  return name;
}

function levelLabel(level: OutlineChainLevel): string {
  const tokens: string[] = [];
  if (level.exported) tokens.push("export");
  tokens.push(outlineKindLabel(level.kind));
  const name = sanitizedLevelName(level);
  if (level.kind !== "re-export" && name !== "") tokens.push(name);
  return tokens.join(" ");
}

/**
 * The description after `[L<line> · ` on an outline row: visibility, kind, enclosing chain, and the
 * innermost decorated span. One-line symbols omit the span; a multi-line re-export adds its name
 * count.
 */
export function formatOutlineRowDescription(symbol: OutlineSymbol): string {
  const levels = symbol.chain.slice(-HEADER_CHAIN_MAX_LEVELS);
  const innermost = levels.at(-1);
  if (innermost === undefined) return outlineKindLabel(symbol.kind);
  const chain = levels.map(levelLabel).join(" > ");
  const start = innermost.startLine;
  const end = innermost.endLine;
  if (symbol.kind === "re-export") {
    if (start < end) {
      const names = symbol.nameCount === undefined ? "" : `; ${symbol.nameCount} names`;
      return `${chain} (${start}-${end}${names})`;
    }
    return chain;
  }
  return start < end ? `${chain} (${start}-${end})` : chain;
}

/** The complete outline row header the section header renders for one declaration point. */
export function formatOutlineRowHeader(symbol: OutlineSymbol): string {
  return `[L${symbol.line} · ${formatOutlineRowDescription(symbol)}]`;
}
