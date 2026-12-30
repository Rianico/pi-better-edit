import xxhash from "xxhash-wasm";
import { reportDiagnostic } from "../diagnostics.js";

export type Hasher = {
  h32(input: string, seed?: number): number;
  h64ToString(input: string, seed?: bigint): string;
};

let hasher: Hasher | null = null;

function getH(): Hasher {
  if (hasher) return hasher;
  throw new Error(
    "xxhash-wasm hasher not initialized; await initHasher() before calling hashline APIs.",
  );
}

const hasherP: Promise<Hasher> = xxhash()
  .then((h) => {
    // SAFETY: xxhash-wasm instance exposes h32/h64ToString matching Hasher shape; cast bridges untyped wasm binding and is validated at runtime via getH/initHasher.
    hasher = h as unknown as Hasher;
    return hasher;
  })
  .catch((err: unknown) => {
    reportDiagnostic("hashline", "xxhash-wasm initialization failed:", err);
    throw err;
  });

export function initHasher(): Promise<Hasher> {
  return hasherP;
}

const XXH32_P1 = 2654435761;
const XXH32_P2 = 2246822519;
const XXH32_P3 = 3266489917;
const XXH32_P4 = 668265263;
const XXH32_P5 = 374761393;

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r)) | 0;
}

/**
 * SAFETY: pure-JS XXH32 over ASCII only, bit-exact with the xxhash-wasm `h32`
 * this project persists (unsigned, matching `xxh32`'s `>>> 0`). Returns -1
 * when any UTF-16 code unit exceeds 0x7f — for pure ASCII code units are the
 * UTF-8 bytes, so skipping the wasm TextEncoder step is exact; anything else
 * falls back to wasm. This is standard XXH32 (including the canonical
 * >=16-byte accumulator merge), and xxhash-wasm implements the same standard
 * algorithm, so the two are bit-exact — test/hashline/xxh32-parity.test.ts
 * pins the equivalence against xxhash-wasm itself as the oracle. Lane reads
 * stay hand-inlined: `pnpm run bench:xxh32` measured a helper-lane variant at
 * instruction parity but far higher cycles, so deduplication is a regression.
 */
export function xxh32Ascii(input: string, seed = 0): number {
  const len = input.length;
  const s = seed >>> 0;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (s + XXH32_P1 + XXH32_P2) | 0;
    let v2 = (s + XXH32_P2) | 0;
    let v3 = s | 0;
    let v4 = (s - XXH32_P1) | 0;
    const limit = len - 16;
    do {
      let a = input.charCodeAt(p);
      let b = input.charCodeAt(p + 1);
      let c = input.charCodeAt(p + 2);
      let d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v1 = Math.imul(
        rotl32((v1 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
      a = input.charCodeAt(p);
      b = input.charCodeAt(p + 1);
      c = input.charCodeAt(p + 2);
      d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v2 = Math.imul(
        rotl32((v2 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
      a = input.charCodeAt(p);
      b = input.charCodeAt(p + 1);
      c = input.charCodeAt(p + 2);
      d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v3 = Math.imul(
        rotl32((v3 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
      a = input.charCodeAt(p);
      b = input.charCodeAt(p + 1);
      c = input.charCodeAt(p + 2);
      d = input.charCodeAt(p + 3);
      if ((a | b | c | d) > 0x7f) return -1;
      v4 = Math.imul(
        rotl32((v4 + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P2)) | 0, 13),
        XXH32_P1,
      );
      p += 4;
    } while (p <= limit);
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) | 0;
  } else {
    h = (s + XXH32_P5) | 0;
  }
  h = (h + len) | 0;
  while (p + 4 <= len) {
    const a = input.charCodeAt(p);
    const b = input.charCodeAt(p + 1);
    const c = input.charCodeAt(p + 2);
    const d = input.charCodeAt(p + 3);
    if ((a | b | c | d) > 0x7f) return -1;
    h = Math.imul(
      rotl32((h + Math.imul(a | (b << 8) | (c << 16) | (d << 24), XXH32_P3)) | 0, 17),
      XXH32_P4,
    );
    p += 4;
  }
  while (p < len) {
    const c = input.charCodeAt(p);
    if (c > 0x7f) return -1;
    h = Math.imul(rotl32((h + Math.imul(c, XXH32_P5)) | 0, 11), XXH32_P1);
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, XXH32_P2);
  h ^= h >>> 13;
  h = Math.imul(h, XXH32_P3);
  h ^= h >>> 16;
  return h >>> 0;
}

export function xxh32(input: string, seed = 0): number {
  const hasher = getH();
  const ascii = xxh32Ascii(input, seed);
  if (ascii >= 0) return ascii;
  return hasher.h32(input, seed) >>> 0;
}
export function contentChecksum(content: string): string {
  return getH().h64ToString(content);
}
