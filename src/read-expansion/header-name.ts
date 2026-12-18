/** Shared bounds for model-facing header clauses and outline row chains. */
const HEADER_NAME_MAX = 60;
export const HEADER_CHAIN_MAX_LEVELS = 3;

/** Collapse a symbol name to what one header line can carry safely. */
export function sanitizeHeaderName(value: string): string {
  const collapsed = value
    .replace(/[[\]]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim();
  return collapsed.slice(0, HEADER_NAME_MAX).trim();
}
