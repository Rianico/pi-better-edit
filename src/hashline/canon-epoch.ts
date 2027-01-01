/**
 * Alignment canon and snapshot epoch (ADR-0013): the trim-only canon digest answers "did this line
 * survive an edge-only reformat", never identity — anchors derive from raw bytes in
 * `anchor-allocator.ts`. This module also owns the snapshot-epoch shape and the content-bound
 * snapshot-checksum token registry, so epoch consumers never import the allocator (or vice versa
 * through a cycle): `hasher.ts` stays a pure xxhash leaf below this module.
 */
import { DomainError } from "../domain-errors.js";
import { contentChecksum, xxh32 } from "./hasher.js";

/**
 * CANON_VERSION 4 (issue #292): the canon is trim-only. It strips one leading and one trailing run of the frozen
 * 28-code-point whitespace class below, never an interior run, so intra-line whitespace is significant: a foreign
 * writer that rewrites whitespace inside a line — inside a string literal too, `"a b"` -> `"ab"` — changes the canon
 * string, so `canonDigest` no longer reproduces the digest the lease recorded, pairing breaks and the edit rejects
 * fail-closed on the retired lease. Prior versions: v3 (issue #22) fixed the frozen class below, replacing v2's
 * ASCII-only class of docs/.archive_adrs/0005-whitespace-insensitive-anchors.md; the amendment and migration
 * notes are in docs/.archive_adrs/0029-canon-v3-frozen-whitespace-class.md. Snapshot keys carry the version first
 * (`${CANON_VERSION}:${ANCHOR_GENERATION}:${checksum}`), so a prior-canon row's key is stale: raw anchors stay valid,
 * while the canon evidence beside them stays fenced by the epoch (`src/snapshot-store/epoch.ts`); no migration runs
 * and no pre-v4 constant is retained.
 */
export const CANON_VERSION = 4;

/**
 * ANCHOR_GENERATION 2 (issue #230, docs/adr/0013-anchor-identity-derives-from-raw-bytes.md): the file-scoped anchor-derivation
 * generation. It covers exactly: (1) the width (`HASH_LEN`, `ALPHA`, `HASH_SPACE`/`USABLE_HASH_SPACE`); (2) the (path, content)
 * seeding (`fileBaseIndex` seeds xxh32 with the canonical absolute path, `contentBaseIndex` the content-only fallback) —
 * generation 2 seeds on RAW line bytes, generation 1 on the canonicalised line, because `canon` folds 28 whitespace code points
 * and a canon-seeded identity cannot tell `const s = "a`+NBSP+`b";` from `const s = "a b";`; (3) the all-digit reservation and
 * (4) the probe stride (`HASH_PROBE_STRIDE`, coprime with both spaces). Bump it whenever any of those change.
 *
 * Single owner of the literal: anchor reuse (the undo restore fallback, `anchorsForSnapshotHash`, the open-time
 * sweep) reads this axis only. A generation change invalidates both the anchors and the stored canon evidence; a
 * canon-only change keeps the raw anchors valid and fences only the evidence (`src/snapshot-store/epoch.ts`).
 */
export const ANCHOR_GENERATION = 2;

/**
 * The single snapshot-epoch shape validator (#453 round-3): exactly three `:`-separated parts,
 * digit canon/generation, and a 16-hex checksum STRING (leading zeros preserved, never routed
 * through `Number`). Lives here because both `snapshot-store/epoch.ts` and the anchor
 * allocator must use it, and this module sits below both (it imports only `hasher.ts`),
 * keeping the dependency acyclic.
 */
export function parseSnapshotEpochShape(
  hash: string | null | undefined,
): { canonVersion: number; anchorGeneration: number; checksum: string } | undefined {
  if (typeof hash !== "string") return undefined;
  const parts = hash.split(":");
  if (parts.length !== 3) return undefined;
  const [canon, generation, checksum] = parts;
  if (canon === undefined || generation === undefined || checksum === undefined) return undefined;
  if (!/^\d+$/.test(canon) || !/^\d+$/.test(generation)) return undefined;
  if (checksum.length !== 16 || !/^[0-9a-f]+$/.test(checksum)) return undefined;
  return { canonVersion: Number(canon), anchorGeneration: Number(generation), checksum };
}

/** A precomputed snapshot hash is trusted only when it parses under the single epoch-shape validator (`hasher.ts`, shared with `snapshot-store/epoch.ts`) naming the current epoch (#453 round-3): malformed keys like `4:2:`, `4:2:a:b` or a non-16-hex checksum fall back to a recomputed checksum. Shape alone does not bind the key to any content — callers verify that separately (see `hashesFor`). */
export function currentEpochSnapshotHash(hash: string | undefined): string | undefined {
  const epoch = parseSnapshotEpochShape(hash);
  if (epoch === undefined) return undefined;
  return epoch.canonVersion === CANON_VERSION && epoch.anchorGeneration === ANCHOR_GENERATION
    ? hash
    : undefined;
}
/**
 * An explicit code-point list, never a Unicode property escape: \p{White_Space} and \p{Cf}
 * drift with engine versions while a versioned canon must be a frozen function (issue #22).
 * Frozen set, 6 + 3 + 11 + 5 + 3 = 28 code points: TAB, LF, VT, FF, CR, SP; NEL, NBSP, OGHAM
 * SPACE; EN QUAD…HAIR SPACE (U+2000–U+200A); LINE/PARAGRAPH SEPARATOR, NARROW NBSP, MEDIUM

 * MATHEMATICAL SPACE, IDEOGRAPHIC SPACE; LRM, RLM, ZWNBSP/BOM.
 */
const CANON_CODE_POINTS = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
  0x3000, 0x200e, 0x200f, 0xfeff,
] as const;
const CANON_CLASS = CANON_CODE_POINTS.map((cp) => `\\u${cp.toString(16).padStart(4, "0")}`).join(
  "",
);
/**
 * Anchored and trim-only (#292): each class matches one run at an edge, never an interior one, because the
 * dropped `g` class also stripped interior runs and folded `"a b"` into `"ab"` — letting a foreign writer
 * rewrite a literal's interior and still pair with the served line.
 */
const CANON_LEAD_RE = new RegExp(`^[${CANON_CLASS}]+`);
const CANON_TRAIL_RE = new RegExp(`[${CANON_CLASS}]+$`);
const CANON_SPACE = new Uint8Array(0x10000);
for (const codePoint of CANON_CODE_POINTS) CANON_SPACE[codePoint] = 1;

/**
 * The frozen regex spelling, normative for the `canon()` fast path's exact output over every
 * UTF-16 code unit. Tests compare the two implementations exhaustively.
 */
export function canonByFrozenRegex(line: string): string {
  return line.replace(CANON_LEAD_RE, "").replace(CANON_TRAIL_RE, "");
}

export function canon(line: string): string {
  let start = 0;
  let end = line.length;
  while (start < end && CANON_SPACE[line.charCodeAt(start)] === 1) start++;
  while (end > start && CANON_SPACE[line.charCodeAt(end - 1)] === 1) end--;
  return start === 0 && end === line.length ? line : line.slice(start, end);
}

/**
 * SAFETY: the canon digest — `String(xxh32(canon(line)))`, the exact value `line_lineage.canon_hash`
 * and `served_leases.canon_hash` persist. Canon evidence is compared as digests so no canon text is
 * ever stored twice in the session database (#151): a candidate reproduces a served line iff its
 * digest equals the digest the lease recorded for that anchor.
 */
export function canonDigestU32(line: string): number {
  return xxh32(canon(line));
}

export function canonDigest(line: string): string {
  return String(canonDigestU32(line));
}

/**
 * SAFETY: the raw-line digest — the exact value `line_lineage.raw_hash` persists (#344). It exists because
 * the trim-only canon folds leading/trailing whitespace, so `"    }"` and `"  }"` share one `canon_hash` while
 * remaining byte-distinct lines with distinct anchors. Ordinal carry compares raw digests so it can prove a
 * prior run of lines holds ONE spelling; the canon alone cannot. A missing row value (legacy lineage) fails
 * closed at the carry gate, never open.
 */
export function rawDigestU32(line: string): number {
  return xxh32(line);
}

export function rawDigest(line: string): string {
  return String(rawDigestU32(line));
}

/**
 * SAFETY: fused canon+raw digests, bit-exact with `canonDigestU32`/`rawDigestU32`
 * called separately. When canon leaves the line untouched the raw digest is
 * the canon digest, so one hash serves both outputs (#452).
 */
export function lineDigestsU32(line: string): { canonHash: number; rawHash: number } {
  const canonical = canon(line);
  const rawHash = xxh32(line);
  return { canonHash: canonical === line ? rawHash : xxh32(canonical), rawHash };
}

export function fillLineDigests(
  lines: readonly string[],
  canonOut: Uint32Array,
  rawOut: Uint32Array,
): void {
  if (canonOut.length !== lines.length || rawOut.length !== lines.length) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message:
        `fillLineDigests requires one canon and raw slot per line, got ` +
        `${canonOut.length} canon, ${rawOut.length} raw, ${lines.length} lines.`,
    });
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const canonical = canon(line);
    const rawHash = xxh32(line);
    canonOut[index] = canonical === line ? rawHash : xxh32(canonical);
    rawOut[index] = rawHash;
  }
}
/**
 * Provenance token for in-process-computed line digests (#453 round-3): module-private
 * registries keyed by the exact pair `mintBrandedLineDigests` returned, holding the registry's
 * own copies. `alignToLatestLineage` mints the pair it just computed from the same lines it
 * aligned, so snapshot materialization can trust the registry copies (fetched via
 * `brandedLineDigestsOf`, which slice-copies again) instead of rehashing every line. This is
 * module-boundary provenance, not cryptographic unforgeability: any code inside this process
 * that obtains the returned pair object holds the token, by design.
 */
const brandedDigestCopies = new WeakMap<
  Uint32Array,
  { canonHashes: Uint32Array; rawHashes: Uint32Array }
>();
const brandedDigestCanonByRaw = new WeakMap<Uint32Array, Uint32Array>();

/**
 * Mint a branded digest pair from digests just computed in-process (alignment site only,
 * #453 round-3; exported only so the allocator's alignment site can mint; no other caller may).
 * The returned arrays are fresh copies; the registry privately stores its OWN copies keyed by
 * the returned pair, so later mutation of the returned arrays cannot corrupt what
 * `brandedLineDigestsOf` hands materialization. Provenance is module-boundary only: within
 * this process, holding the returned pair is the token.
 */
export function mintBrandedLineDigests(
  canonHashes: Uint32Array,
  rawHashes: Uint32Array,
): { canonHashes: Uint32Array; rawHashes: Uint32Array } {
  const returnedCanon = Uint32Array.from(canonHashes);
  const returnedRaw = Uint32Array.from(rawHashes);
  brandedDigestCopies.set(returnedCanon, {
    canonHashes: Uint32Array.from(canonHashes),
    rawHashes: Uint32Array.from(rawHashes),
  });
  brandedDigestCanonByRaw.set(returnedRaw, returnedCanon);
  return { canonHashes: returnedCanon, rawHashes: returnedRaw };
}

/** True only for the exact canon/raw pair `mintBrandedLineDigests` minted — never for copies or caller arrays. */
export function isBrandedLineDigests(canonHashes: Uint32Array, rawHashes: Uint32Array): boolean {
  return brandedDigestCanonByRaw.get(rawHashes) === canonHashes;
}

/** Fresh copies of the registry's private digests for a branded pair, or `undefined` when unbranded. Materialization slice-copies at this trust site so neither the registry copies nor the caller's arrays are ever persisted by reference. */
export function brandedLineDigestsOf(
  canonHashes: Uint32Array,
  rawHashes: Uint32Array,
): { canonHashes: Uint32Array; rawHashes: Uint32Array } | undefined {
  if (!isBrandedLineDigests(canonHashes, rawHashes)) return undefined;
  const stored = brandedDigestCopies.get(canonHashes)!;
  return {
    canonHashes: Uint32Array.from(stored.canonHashes),
    rawHashes: Uint32Array.from(stored.rawHashes),
  };
}

/** Identity-only holder for a snapshot-checksum token: any object whose identity the registry keys on; shape is deliberately irrelevant. */
export type SnapshotChecksumHolder = object;

/**
 * Content-bound snapshot-checksum tokens by holder identity (#453 round-3 follow-up): a
 * module-private `WeakMap` keyed by the decoded-content HOLDER object (never the content
 * string), minted only at internal sites that computed the checksum from that holder's own
 * content (`loader.readNormFile`, `prepareFile`, `LineTable.snapshotHash`). The mint
 * functions are not re-exported from `snapshot-store`, so public-seam callers cannot mint.
 * Verification also requires the stored content string to be the very string presented
 * (`===`), so a token never validates different content; holder-less keys recompute once
 * at the boundary (round-3 stale-key semantics unchanged). Module-boundary provenance only.
 */
const snapshotChecksumTokens = new WeakMap<object, { content: string; checksum: string }>();

/** Mint (or overwrite) the token binding `holder` to `checksum(content)`; internal mint sites only. */
export function registerSnapshotChecksum<T extends object>(
  holder: T,
  content: string,
  checksum: string,
): void {
  snapshotChecksumTokens.set(holder, { content, checksum });
}

/** Compute `content`'s checksum, mint its holder token, and return the checksum (loader/prepareFile/LineTable mint sites). */
export function snapshotChecksumForHolder<T extends object>(holder: T, content: string): string {
  const checksum = contentChecksum(content);
  registerSnapshotChecksum(holder, content, checksum);
  return checksum;
}

/**
 * The token's checksum when `holder` was minted from this exact `content` string and the
 * supplied snapshot hash names that checksum; otherwise `undefined` (caller recomputes).
 */
export function verifiedSnapshotChecksum(
  holder: SnapshotChecksumHolder | undefined,
  content: string,
  snapshotHash: string | undefined,
): string | undefined {
  if (holder === undefined || snapshotHash === undefined) return undefined;
  const entry = snapshotChecksumTokens.get(holder);
  if (entry === undefined || entry.content !== content) return undefined;
  return parseSnapshotEpochShape(snapshotHash)?.checksum === entry.checksum
    ? entry.checksum
    : undefined;
}
