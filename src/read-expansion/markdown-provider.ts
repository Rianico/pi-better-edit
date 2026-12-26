/** Markdown section provider: fence-aware ATX headings through the read-expansion seam. */
import { open, stat as fsStat } from "node:fs/promises";
import { MAX_BYTES, SERVED_MAX_LINES } from "../constants.js";
import type { OutlineChainLevel, OutlineSymbol } from "./ast-provider.js";
import { HEADER_CHAIN_MAX_LEVELS } from "./header-name.js";
import { findMarkdownSection, listMarkdownHeadings } from "./markdown-section.js";
import type { SpanProvider } from "./provider-contract.js";

/** The stat fields the guarded default read needs: regular-file check plus byte size. */
interface MarkdownFileStat {
  isFile(): boolean;
  readonly size: number;
}

export interface MarkdownSpanProviderOptions {
  /** Override file reading (tests can supply source directly). */
  readTextFile?: (path: string) => Promise<string | undefined>;
  /** Override the admission stat for the default read (tests); default is `fs.stat`. */
  statFile?: (path: string) => Promise<MarkdownFileStat | undefined>;
}

export interface MarkdownSpanProvider extends SpanProvider {
  outline(file: string): Promise<readonly OutlineSymbol[]>;
}

const MARKDOWN_EXTENSIONS = [".md", ".markdown"];

/** Whether the dispatch provider should route this path to the Markdown scanner. */
export function isMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase();
  return MARKDOWN_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * Guarded default read: regular files up to MAX_BYTES and SERVED_MAX_LINES visible lines. The opened
 * handle is re-stat'ed so a path swapped after the first stat must still be a regular file. Visible
 * lines count each CRLF, lone CR, or LF terminator once (`pendingCR` carries a CR at a chunk boundary
 * into the next chunk so a split CRLF is not counted twice), plus one for a trailing unterminated
 * line in a non-empty file; refusal is strictly above the limit. Bytes 0x0D/0x0A never occur inside a
 * multi-byte UTF-8 sequence, so counting raw bytes before decode is exact. MAX_BYTES alone bounds
 * bytes, not lines, so without this a many-small-lines file would allocate one heading object per
 * line downstream.
 */
async function defaultReadText(
  path: string,
  statFile: (path: string) => Promise<MarkdownFileStat | undefined> = fsStat,
): Promise<string | undefined> {
  try {
    const stats = await statFile(path);
    if (stats === undefined || !stats.isFile() || stats.size > MAX_BYTES) return undefined;
    const handle = await open(path, "r");
    try {
      const openedStats = await handle.stat();
      if (!openedStats.isFile()) return undefined;
      const chunks: Buffer[] = [];
      let total = 0;
      let terminatorCount = 0;
      let pendingCR = false;
      let lastByte = -1;
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_BYTES) return undefined;
        const chunk = buffer.subarray(0, bytesRead);
        lastByte = chunk.at(-1)!;
        let crAt = chunk.indexOf(13);
        let lfAt = chunk.indexOf(10);
        if (pendingCR) {
          pendingCR = false;
          if (lfAt === 0) lfAt = chunk.indexOf(10, 1);
        }
        while (crAt !== -1 || lfAt !== -1) {
          if (lfAt !== -1 && (crAt === -1 || lfAt < crAt)) {
            terminatorCount++;
            if (terminatorCount > SERVED_MAX_LINES) return undefined;
            lfAt = chunk.indexOf(10, lfAt + 1);
            continue;
          }
          terminatorCount++;
          if (terminatorCount > SERVED_MAX_LINES) return undefined;
          const afterCR = crAt + 1;
          if (afterCR >= chunk.length) {
            pendingCR = true;
            break;
          }
          const step = chunk[afterCR] === 10 ? 2 : 1;
          if (step === 2) lfAt = chunk.indexOf(10, crAt + 2);
          crAt = chunk.indexOf(13, crAt + step);
        }
        chunks.push(Buffer.from(chunk));
      }
      let visibleLineCount = terminatorCount;
      if (total > 0 && lastByte !== 10 && lastByte !== 13) visibleLineCount++;
      if (visibleLineCount > SERVED_MAX_LINES) return undefined;
      return Buffer.concat(chunks).toString("utf-8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Outline symbols for one Markdown text: one `section` row per ATX heading. The kind is the
 * existing non-AST `section` member the Markdown `enclosingChain` already emits (source `"md"`),
 * so outline rows and section notes share one vocabulary. Each row's decorated span is the heading
 * section (heading line through the line before the next equal-or-higher heading, or EOF), and its
 * chain is the enclosing headings outermost first, capped at `HEADER_CHAIN_MAX_LEVELS`. A refused
 * scan (Setext heading, unclosed fence, or unclosed leading frontmatter) and a file with no
 * headings both yield no symbols.
 */
export function markdownOutlineSymbols(text: string): readonly OutlineSymbol[] {
  const headings = listMarkdownHeadings(text);
  if (headings === null || headings.length === 0) return [];
  const stack: Array<{ level: number; chainLevel: OutlineChainLevel }> = [];
  const rows: OutlineSymbol[] = [];
  for (const heading of headings) {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= heading.level) {
      stack.pop();
    }
    const self: OutlineChainLevel = {
      name: heading.title,
      kind: "section",
      startLine: heading.line,
      endLine: heading.endLine,
      exported: false,
    };
    rows.push({
      name: heading.title,
      kind: "section",
      line: heading.line,
      startLine: heading.line,
      endLine: heading.endLine,
      exported: false,
      chain: [...stack.map((entry) => entry.chainLevel), self].slice(-HEADER_CHAIN_MAX_LEVELS),
    });
    stack.push({ level: heading.level, chainLevel: self });
  }
  return rows;
}

/** Build a Markdown section provider; any unreadable or non-Markdown file declines. */
export function createMarkdownSpanProvider(
  options: MarkdownSpanProviderOptions = {},
): MarkdownSpanProvider {
  const readText =
    options.readTextFile ?? ((path: string) => defaultReadText(path, options.statFile ?? fsStat));
  return {
    async enclosingChain(file, window) {
      if (!("offset" in window) || !("limit" in window)) return { refusal: "provider_declined" };
      if (!isMarkdownPath(file)) return { refusal: "no_provider" };
      const text = await readText(file);
      if (text === undefined) return { refusal: "provider_declined" };
      const section = findMarkdownSection(text, window.offset, window.offset + window.limit - 1);
      if (section === null) return { refusal: "boundary_crossing" };
      return {
        spans: [
          {
            start: section.start,
            end: section.end,
            kind: "section",
            name: section.title,
            source: "md",
          },
        ],
      };
    },
    async outline(file: string): Promise<readonly OutlineSymbol[]> {
      if (!isMarkdownPath(file)) return [];
      const text = await readText(file);
      if (text === undefined) return [];
      return markdownOutlineSymbols(text);
    },
  };
}
