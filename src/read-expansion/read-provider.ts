/** The one provider the read tool receives: Markdown, paragraphs, data, shell or AST by path. */
import { createAstSpanProvider, type AstSpanProviderOptions } from "./ast-provider.js";
import { createBashSpanProvider, isShellPath } from "./bash-provider.js";
import { grammarLanguageForFile } from "./grammar-manifest.js";
import { createMarkdownSpanProvider, isMarkdownPath } from "./markdown-provider.js";
import { createParagraphSpanProvider, isDataPath, isPlainTextPath } from "./paragraph-provider.js";
import type { OutlineCapableProvider, SpanSource } from "./provider-contract.js";

type ProviderSlot = "markdown" | "none" | "paragraph" | "bash" | "ast";

interface ProviderRoute {
  readonly slot: ProviderSlot;
  /** The source this path's provider answers with, or `undefined` when no provider is registered. */
  readonly source: SpanSource | undefined;
}

/**
 * The one path-dispatch ladder, in priority order. `providerSourceFor` (the read's pre-lookup
 * gate, which must decline a data file or unregistered extension before any provider is called)
 * and `createReadSpanProvider`'s dispatch both read this table, so the two cannot drift.
 */
const PROVIDER_LADDER: ReadonlyArray<{
  readonly matches: (file: string) => boolean;
  readonly route: ProviderRoute;
}> = [
  { matches: (file) => isMarkdownPath(file), route: { slot: "markdown", source: "md" } },
  { matches: (file) => isDataPath(file), route: { slot: "none", source: undefined } },
  { matches: (file) => isPlainTextPath(file), route: { slot: "paragraph", source: "text" } },
  { matches: (file) => isShellPath(file), route: { slot: "bash", source: "ast" } },
  {
    matches: (file) => grammarLanguageForFile(file) !== undefined,
    route: { slot: "ast", source: "ast" },
  },
];

function routeFor(file: string): ProviderRoute {
  return (
    PROVIDER_LADDER.find((entry) => entry.matches(file))?.route ?? {
      slot: "none",
      source: undefined,
    }
  );
}

/**
 * The source this path's provider answers with, or `undefined` when no provider is registered.
 *
 * The read's pre-lookup gate uses this to decline a data file or an unregistered extension before a
 * provider is called, so an ordinary read pays no parse work and writes no log row.
 */
export function providerSourceFor(file: string): SpanSource | undefined {
  return routeFor(file).source;
}

export type ReadSpanProviderOptions = AstSpanProviderOptions;

/** Compose the text-shaped and AST providers behind the existing read seam. */
export function createReadSpanProvider(
  options: ReadSpanProviderOptions = {},
): OutlineCapableProvider {
  const ast = createAstSpanProvider(options);
  const textOptions =
    options.readTextFile === undefined ? {} : { readTextFile: options.readTextFile };
  const markdown = createMarkdownSpanProvider(textOptions);
  const paragraph = createParagraphSpanProvider(textOptions);
  const bash = createBashSpanProvider(textOptions);
  return {
    get runtimeAbsent() {
      return ast.runtimeAbsent === true;
    },
    prefetch(cwd?: string) {
      return ast.prefetch?.(cwd);
    },
    enclosingChain(file, window, context) {
      switch (routeFor(file).slot) {
        case "markdown":
          return markdown.enclosingChain(file, window);
        case "none":
          return { refusal: "no_provider" };
        case "paragraph":
          return paragraph.enclosingChain(file, window, context);
        case "bash":
          return bash.enclosingChain(file, window);
        case "ast":
          return ast.enclosingChain(file, window);
      }
    },
    outline(file) {
      return routeFor(file).slot === "markdown" ? markdown.outline(file) : ast.outline(file);
    },
  };
}
