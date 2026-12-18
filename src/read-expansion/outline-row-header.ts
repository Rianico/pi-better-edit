import type { OutlineChainLevel, OutlineKind, OutlineSymbol } from "./ast-provider.js";
import { spanKindLabel, type SpanKind } from "./span-kind.js";

/** The model-facing kind labels for outline rows: `type` for aliases and `re-export` for exports. */
function outlineKindLabel(kind: OutlineKind): string {
  if (kind === "typeAlias") return "type";
  if (kind === "re-export") return "re-export";
  return spanKindLabel(kind as SpanKind);
}

function levelLabel(level: OutlineChainLevel): string {
  const tokens: string[] = [];
  if (level.exported) tokens.push("export");
  tokens.push(outlineKindLabel(level.kind));
  if (level.kind !== "re-export" && level.name !== "") tokens.push(level.name);
  return tokens.join(" ");
}

function symbolLevels(symbol: OutlineSymbol): readonly OutlineChainLevel[] {
  const chain = symbol.chain;
  if (chain !== undefined && chain.length > 0) return chain;
  const startLine = symbol.startLine ?? symbol.line;
  const endLine = symbol.endLine ?? symbol.line;
  return [
    {
      name: symbol.name,
      kind: symbol.kind,
      startLine,
      endLine,
      exported: symbol.exported === true,
    },
  ];
}

/**
 * The description after `[L<line> · ` on an outline row: visibility, kind, enclosing chain, and the
 * innermost decorated span. One-line symbols omit the span; a multi-line re-export adds its name
 * count.
 */
export function formatOutlineRowDescription(symbol: OutlineSymbol): string {
  const levels = symbolLevels(symbol);
  const innermost = levels[levels.length - 1]!;
  const chain = levels.map(levelLabel).join(" > ");
  const start = innermost.startLine;
  const end = innermost.endLine;
  if (symbol.kind === "re-export") {
    if (start < end) return `${chain} (${start}-${end}; ${symbol.nameCount ?? 0} names)`;
    return chain;
  }
  return start < end ? `${chain} (${start}-${end})` : chain;
}

/** The complete outline row header the section header renders for one declaration point. */
export function formatOutlineRowHeader(symbol: OutlineSymbol): string {
  return `[L${symbol.line} · ${formatOutlineRowDescription(symbol)}]`;
}
