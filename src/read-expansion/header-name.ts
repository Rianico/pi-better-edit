/** Shared bounds for model-facing header clauses and outline row chains. */
const HEADER_NAME_MAX = 60;
export const HEADER_CHAIN_MAX_LEVELS = 3;

const WHITESPACE_RE = /\s/;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/u;

/**
 * Collapse a symbol name to what one header line can carry safely. Streams code points and stops
 * once HEADER_NAME_MAX output code points are collected, so a huge title costs O(HEADER_NAME_MAX)
 * per row instead of rescanning the whole title. Semantics mirror the former regex pipeline:
 * brackets are stripped first (without breaking a whitespace run), each whitespace run collapses
 * to one space, then Cc/Cf code points are stripped (they still break a whitespace run, since
 * collapsing ran first), and the result is trimmed and capped at 60 code points.
 */
export function sanitizeHeaderName(value: string): string {
  const output: string[] = [];
  let inWhitespaceRun = false;
  let started = false;
  for (const ch of value) {
    if (ch === "[" || ch === "]") continue;
    if (WHITESPACE_RE.test(ch)) {
      if (inWhitespaceRun) continue;
      inWhitespaceRun = true;
      if (!started) continue;
      output.push(" ");
    } else {
      inWhitespaceRun = false;
      if (CONTROL_OR_FORMAT_RE.test(ch)) continue;
      started = true;
      output.push(ch);
    }
    if (output.length >= HEADER_NAME_MAX) break;
  }
  while (output.at(-1) === " ") output.pop();
  return output.join("");
}
