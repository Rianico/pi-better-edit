/**
 * SAFETY: mirror-codec — the pure payload codec for `served_session_meta.hashes` (#455).
 *
 * Three stored forms share the column plus the `mirror_mode` discriminator: legacy (mode NULL,
 * a JSON array, readable forever), spans (mode "spans", non-null positions only — lossless,
 * compact when sparse), and dense (mode "dense", no payload: the bound snapshot's lineage
 * anchors duplicate-resolved on load — a full-file mirror costs one small row, not a huge array).
 *
 * Decoding sniffs the payload form (`[` legacy, `{` spans); anything neither parses to is
 * `undefined` and drops to corrupt-mirror handling — never a guessed mirror.
 */
import { isAnchorSpelling } from "../hashline/alphabet.js";
import { SERVED_MAX_LINES } from "../constants.js";

export type ServedMirrorMode = "dense" | "spans";

interface SpansMirrorPayload {
  len: number;
  at: Record<string, string>;
}

/** The spans payload for a materialized mirror: length plus its non-null positions only. */
export function encodeSpansPayload(values: readonly (string | null)[]): string {
  const at: Record<string, string> = {};
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value !== null && value !== undefined) at[i] = value;
  }
  const payload: SpansMirrorPayload = { len: values.length, at };
  return JSON.stringify(payload);
}

/** The legacy JSON-array mirror, or `undefined` when `raw` is not a valid one. */
export function parseLegacyServedList(raw: string): (string | null)[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (const entry of parsed) {
    if (entry === null) continue;
    if (!isAnchorSpelling(entry)) return undefined;
  }
  return parsed as (string | null)[];
}

/** The spans mirror for `raw`, or `undefined` when it is not a valid spans payload. */
function decodeSpansPayload(raw: string): (string | null)[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { len, at } = parsed as { len?: unknown; at?: unknown };
  if (typeof len !== "number" || !Number.isSafeInteger(len) || len < 0) return undefined;
  if (len > SERVED_MAX_LINES) return undefined;
  if (typeof at !== "object" || at === null || Array.isArray(at)) return undefined;
  const values: (string | null)[] = Array.from({ length: len }, () => null);
  for (const [key, value] of Object.entries(at as Record<string, unknown>)) {
    const position = Number(key);
    if (!Number.isSafeInteger(position) || String(position) !== key) return undefined;
    if (position < 0 || position >= len) return undefined;
    if (!isAnchorSpelling(value)) return undefined;
    values[position] = value;
  }
  return values;
}

/** The stored mirror for a `hashes` payload, sniffed by form; `undefined` when neither parses. */
export function decodeMirrorPayload(raw: string): (string | null)[] | undefined {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("[")) return parseLegacyServedList(raw);
  if (trimmed.startsWith("{")) return decodeSpansPayload(raw);
  return undefined;
}

/**
 * The duplicate resolution every dense write applied (`patchServedDenseHashes` branch one):
 * an anchor keeps only its LAST position, earlier occurrences read `null`. Applied to lineage
 * anchors on a dense load so the derived mirror is byte-identical to the array the legacy
 * writer would have stored.
 *
 * Fast path: a pre-sized open-addressing typed table keyed by the packed anchor word,
 * assigning `out[i]` in place in a single pass. The exact Map implementation below is the
 * fallback for small inputs, non-anchor-width or non-Latin1 anchors (which would collide when
 * truncated/packed), and inputs whose required capacity would exceed the bound (so table
 * memory stays ~2 MiB instead of growing to 16 MiB at 1M anchors).
 */
export function dedupServedAnchors(anchors: readonly string[]): (string | null)[] {
  return dedupServedAnchorsInner(anchors).values;
}

/** Test-only seam reporting which path a dedup took; the public function delegates here. */
export function dedupServedAnchorsForTests(anchors: readonly string[]): {
  values: (string | null)[];
  path: "typed" | "map";
} {
  return dedupServedAnchorsInner(anchors);
}

const DEDUP_TYPED_MIN = 64;
const DEDUP_TYPED_MAX_CAPACITY = 262144;

function dedupViaMap(anchors: readonly string[]): (string | null)[] {
  const out: (string | null)[] = Array.from({ length: anchors.length }, () => null);
  const lastPositionByAnchor = new Map<string, number>();
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]!;
    const previous = lastPositionByAnchor.get(anchor);
    if (previous !== undefined) out[previous] = null;
    lastPositionByAnchor.set(anchor, i);
    out[i] = anchor;
  }
  return out;
}

function dedupServedAnchorsInner(anchors: readonly string[]): {
  values: (string | null)[];
  path: "typed" | "map";
} {
  const n = anchors.length;
  if (n < DEDUP_TYPED_MIN) return { values: dedupViaMap(anchors), path: "map" };
  let capacity = DEDUP_TYPED_MIN;
  while (capacity < n * 2) capacity <<= 1;
  if (capacity > DEDUP_TYPED_MAX_CAPACITY) return { values: dedupViaMap(anchors), path: "map" };
  const mask = capacity - 1;
  const keys = new Uint32Array(capacity);
  const positions = new Int32Array(capacity).fill(-1);
  const out: (string | null)[] = [];
  out.length = n;
  for (let i = 0; i < n; i++) {
    const anchor = anchors[i]!;
    if (anchor.length !== 4) return { values: dedupViaMap(anchors), path: "map" };
    const c0 = anchor.charCodeAt(0);
    const c1 = anchor.charCodeAt(1);
    const c2 = anchor.charCodeAt(2);
    const c3 = anchor.charCodeAt(3);
    if (c0 > 0xff || c1 > 0xff || c2 > 0xff || c3 > 0xff) {
      return { values: dedupViaMap(anchors), path: "map" };
    }
    const word = (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) >>> 0;
    let slot = Math.imul(word, 0x9e3779b1) & mask;
    while (positions[slot] !== -1) {
      if (keys[slot] === word) {
        out[positions[slot]!] = null;
        positions[slot] = i;
        break;
      }
      slot = (slot + 1) & mask;
    }
    if (positions[slot] === -1) {
      keys[slot] = word;
      positions[slot] = i;
    }
    out[i] = anchor;
  }
  return { values: out, path: "typed" };
}
