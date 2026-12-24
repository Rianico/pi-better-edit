import type { LineEnding, LineEndingCounts } from "../edit-diff.js";

export interface DecodedText {
  bom: string;
  normalized: string;
  originalEnding: LineEnding;
  endingCounts: LineEndingCounts;
  lines: string[];
}

/**
 * One pass over the decoded text: strips a leading BOM, counts raw terminators, picks the
 * original ending, normalizes CRLF/CR to LF, and splits the normalized lines. The output matches
 * the separate stripBOM/countLineEndings/detectEnding/toLF/splitLines helpers byte-for-byte.
 */
export function decodeTextPass(raw: string): DecodedText {
  const bom = raw.charCodeAt(0) === 0xfeff ? "\uFEFF" : "";
  const text = bom === "" ? raw : raw.slice(1);

  if (text.indexOf("\r") === -1) {
    const lines: string[] = [];
    let lf = 0;
    let lineStart = 0;
    let breakAt = text.indexOf("\n");
    while (breakAt !== -1) {
      lf++;
      lines.push(text.slice(lineStart, breakAt));
      lineStart = breakAt + 1;
      breakAt = text.indexOf("\n", lineStart);
    }
    if (text.length === 0) lines.push("");
    else if (lineStart < text.length) lines.push(text.slice(lineStart));
    return {
      bom,
      normalized: text,
      originalEnding: "\n",
      endingCounts: { crlf: 0, lf, cr: 0 },
      lines,
    };
  }

  let crlf = 0;
  let lf = 0;
  let cr = 0;
  let firstLf = -1;
  let firstCrlf = -1;
  const lines: string[] = [];
  const parts: string[] = [];
  let lineStart = 0;
  let chunkStart = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x0d) {
      const isCrlf = text.charCodeAt(index + 1) === 0x0a;
      if (isCrlf && firstCrlf === -1) firstCrlf = index;
      if (isCrlf && firstLf === -1) firstLf = index + 1;
      if (chunkStart < index) parts.push(text.slice(chunkStart, index));
      parts.push("\n");
      lines.push(text.slice(lineStart, index));
      if (isCrlf) {
        crlf += 1;
        index += 2;
      } else {
        cr += 1;
        index += 1;
      }
      lineStart = index;
      chunkStart = index;
      continue;
    }
    if (code === 0x0a) {
      if (firstLf === -1) firstLf = index;
      lf += 1;
      if (chunkStart < index) parts.push(text.slice(chunkStart, index));
      parts.push("\n");
      lines.push(text.slice(lineStart, index));
      index += 1;
      lineStart = index;
      chunkStart = index;
      continue;
    }
    index += 1;
  }
  if (chunkStart < text.length) parts.push(text.slice(chunkStart));
  if (text.length === 0) lines.push("");
  else if (lineStart < text.length) lines.push(text.slice(lineStart));
  const originalEnding: LineEnding =
    firstLf === -1 ? "\r" : firstCrlf === -1 ? "\n" : firstCrlf < firstLf ? "\r\n" : "\n";
  return {
    bom,
    normalized: parts.join(""),
    originalEnding,
    endingCounts: { crlf, lf, cr },
    lines,
  };
}

/** The decode pass without the line array: same normalized text, endings and line count. */
export interface DecodedTextCounts {
  bom: string;
  normalized: string;
  originalEnding: LineEnding;
  endingCounts: LineEndingCounts;
  /** `splitLines(normalized).length`, known without materializing the lines. */
  lineCount: number;
}

/**
 * Count-only twin of `decodeTextPass` for the read page: identical normalization, terminator
 * counts and ending choice, but no per-line slices on the common LF path. CR/CRLF falls back to
 * the full pass; the parity test pins both to `decodeTextPass`.
 */
export function decodeTextPassCounts(raw: string): DecodedTextCounts {
  const bom = raw.charCodeAt(0) === 0xfeff ? "\uFEFF" : "";
  const text = bom === "" ? raw : raw.slice(1);
  if (text.indexOf("\r") === -1) {
    let lf = 0;
    let breakAt = text.indexOf("\n");
    while (breakAt !== -1) {
      lf++;
      breakAt = text.indexOf("\n", breakAt + 1);
    }
    const lineCount =
      text.length === 0 ? 1 : text.charCodeAt(text.length - 1) === 0x0a ? lf : lf + 1;
    return {
      bom,
      normalized: text,
      originalEnding: "\n",
      endingCounts: { crlf: 0, lf, cr: 0 },
      lineCount,
    };
  }
  const full = decodeTextPass(raw);
  return {
    bom: full.bom,
    normalized: full.normalized,
    originalEnding: full.originalEnding,
    endingCounts: full.endingCounts,
    lineCount: full.lines.length,
  };
}
