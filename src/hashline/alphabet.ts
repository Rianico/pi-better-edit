export const HASH_LEN = 4;

export const HASH_SEP = "│";

export const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const ALPHA_SAFE = ALPHA.replace(/-/g, "\\-");

export const ALPHA_RE = new RegExp(`^[${ALPHA_SAFE}]+$`);

export const HASH_CLASS = `[${ALPHA_SAFE}]{${HASH_LEN}}`;

export const HASH_RE = new RegExp(`^${HASH_CLASS}$`);

/**
 * The anchor-list shape the store persists: every entry must be a current-generation anchor.
 *
 * It lives beside `HASH_RE` — the shape's single owner — rather than beside any one caller, so a
 * row validated on write and re-validated on read cannot disagree about what an anchor is.
 */
const ANCHOR_CODE = new Uint8Array(256);
for (let i = 0; i < ALPHA.length; i++) ANCHOR_CODE[ALPHA.charCodeAt(i)] = 1;

export function isAnchorCode(code: number): boolean {
  return code >= 0 && code < 256 && ANCHOR_CODE[code] === 1;
}

export function isAnchorSpelling(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== HASH_LEN) return false;
  for (let i = 0; i < HASH_LEN; i++) {
    if (!isAnchorCode(value.charCodeAt(i))) return false;
  }
  return true;
}

export function isValidHashList(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const hash of value) {
    if (!isAnchorSpelling(hash)) return false;
  }
  return true;
}
