import { constants } from "node:fs";
import { stat } from "node:fs/promises";
import { defaultHashIdentity } from "../hashline/hash-identity.js";
import { loadFileKindAndText, type FileStats, type LFile } from "./detection.js";
import { resolveTarget } from "../fs-write.js";
import { toCwd } from "../paths.js";
import { abortIf } from "../utils.js";
import { DomainError } from "../domain-errors.js";
import { valKind, valAccess } from "../validation.js";
import { visibleLineTotal } from "./line-walker.js";
import { decodeTextPass, decodeTextPassCounts } from "./decode.js";
import { loadHashStore, type HashStore } from "../hash-store.js";
import type { AnchorWalk } from "../hashline/hash-identity.js";
import { cacheKey, snapshotIOFor } from "../snapshot-store";
import { snapshotChecksumForHolder, type SnapshotChecksumHolder } from "../hashline/hasher.js";
import type { NormFile, NormText } from "./types.js";

export type { NormFile, NormText } from "./types.js";

/**
 * The `stat(2)` identity of one file version: the four numbers a stat key is built from.
 *
 * WHY ctime and not just mtime: userspace can set mtime (`utimes`, `rsync --times`), but it cannot set
 * ctime — a write bumps ctime even when the caller restores the mtime and keeps the size. That is what
 * makes "same size, same mtime, different bytes" a detectable change instead of an invisible one.
 */
// Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md
export type StatIdentity = { ino: number; size: number; mtimeMs: number; ctimeMs: number };

/**
 * The opaque key a read stamps on the snapshot it materialized. Deliberately a string: the
 * store compares it, it never interprets it, and it round-trips exact doubles (`String(n)` is shortest
 * round-trip), so no float column equality decides whether a file is unchanged.
 */
export function statKeyOf(info: StatIdentity): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

export type SnapInfo = {
  snapshotId: string;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
};

function fmtSnapId(
  canonicalPath: string,
  info: { ino: number; mtimeMs: number; ctimeMs: number; size: number },
  checksum?: string,
): string {
  return `v2|${canonicalPath}|${info.ino}|${info.mtimeMs}|${info.ctimeMs}|${info.size}${checksum ? `|${checksum}` : ""}`;
}
/**
 * The snapshot id for a file whose bytes were already proven to be `checksum` at this `stat(2)`
 * identity. `fileSnap` resolves the path first; a caller that already holds a canonical path (and the
 * load's `Stats`) builds the identical string without another `realpath`.
 */
export function snapshotIdFor(
  canonicalPath: string,
  info: StatIdentity,
  checksum?: string,
): string {
  return fmtSnapId(canonicalPath, info, checksum);
}

export async function fileSnap(
  absolutePath: string,
  checksum?: string,
  preloadedStats?: FileStats,
): Promise<SnapInfo> {
  const canonicalPath = await resolveTarget(absolutePath);
  const stats: FileStats = preloadedStats ?? (await stat(canonicalPath));
  // Ref: docs/.archive_adrs/0013-pos-free-roundtrip-optimization.md
  const effectiveChecksum = checksum ?? undefined;
  return {
    snapshotId: fmtSnapId(canonicalPath, stats, effectiveChecksum),
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    size: stats.size,
  };
}

export interface DecodeNormOptions {
  signal?: AbortSignal;
  accessMode?: number;
  preloadedFile?: LFile;
  /** The anchor-space line cap; omit to load without one (a caller that serves no anchors). */
  maxLines?: number;
}

export interface ReadNormOptions extends DecodeNormOptions {
  store?: HashStore;
  noPersist?: boolean;
}

/**
 * The decode/normalize half of the load path, shared by the served and verbatim seams: kind
 * admission, BOM strip, CRLF→LF, and the invalid-UTF-8 disclosure. `maxLines` is the anchor-space
 * cap — an edit-domain limit — so a caller that serves no anchors omits it and gets an uncapped read.
 */
export async function decodeNormText(
  path: string,
  cwd: string,
  options?: DecodeNormOptions,
): Promise<NormText> {
  const absolutePath = toCwd(path, cwd);
  const resolvedPath = await resolveTarget(absolutePath);
  const signal = options?.signal;
  const accessMode = options?.accessMode ?? constants.R_OK;

  abortIf(signal);
  await valAccess(resolvedPath, path, accessMode);

  abortIf(signal);
  const file =
    options?.preloadedFile ??
    (await loadFileKindAndText(resolvedPath, {
      ...(options?.maxLines === undefined ? {} : { maxLines: options.maxLines }),
      displayPath: path,
    }));
  valKind(file, path);
  abortIf(signal);
  const decoded = decodeTextPass(file.text);
  const { bom, normalized, originalEnding, endingCounts, lines } = decoded;

  if (options?.maxLines !== undefined) {
    const lineCount = visibleLineTotal(normalized, lines.length);
    if (lineCount > options.maxLines) {
      throw new DomainError("E_LARGE_FILE", {
        path,
        limitKind: "lines",
        lineCount,
        limit: options.maxLines,
      });
    }
  }

  return {
    absolutePath: resolvedPath,
    normalized,
    lines,
    bom,
    originalEnding,
    hadUtf8DecodeErrors: file.hadUtf8DecodeErrors === true,
    endingCounts,
  };
}

/**
 * The read page's decode: same admission and normalization as `decodeNormText`, but only the line
 * count is materialized unless the caller asks for `lines` (cold read / materialization). A
 * stat-adopted page walks its requested ranges and never needs the full line array.
 */
export interface ReadDecodeOptions extends DecodeNormOptions {
  /** Canonical path already resolved by the caller, so the read does not resolve it twice. */
  resolvedPath?: string;
  /** Materialize `lines` in the same pass (cold read); default false keeps only the count. */
  withLines?: boolean;
}

export async function decodeNormTextForRead(
  path: string,
  cwd: string,
  options?: ReadDecodeOptions,
): Promise<NormText> {
  const absolutePath = toCwd(path, cwd);
  const resolvedPath = options?.resolvedPath ?? (await resolveTarget(absolutePath));
  const signal = options?.signal;
  const accessMode = options?.accessMode ?? constants.R_OK;

  abortIf(signal);
  await valAccess(resolvedPath, path, accessMode);

  abortIf(signal);
  const file =
    options?.preloadedFile ??
    (await loadFileKindAndText(resolvedPath, {
      ...(options?.maxLines === undefined ? {} : { maxLines: options.maxLines }),
      displayPath: path,
    }));
  valKind(file, path);
  abortIf(signal);
  let decoded: ReturnType<typeof decodeTextPassCounts> & { lines?: string[] };
  if (options?.withLines === true) {
    const full = decodeTextPass(file.text);
    decoded = {
      bom: full.bom,
      normalized: full.normalized,
      originalEnding: full.originalEnding,
      endingCounts: full.endingCounts,
      lineCount: full.lines.length,
      lines: full.lines,
    };
  } else {
    decoded = decodeTextPassCounts(file.text);
  }
  const { bom, normalized, originalEnding, endingCounts, lineCount } = decoded;

  if (options?.maxLines !== undefined) {
    const total = visibleLineTotal(normalized, lineCount);
    if (total > options.maxLines) {
      throw new DomainError("E_LARGE_FILE", {
        path,
        limitKind: "lines",
        lineCount: total,
        limit: options.maxLines,
      });
    }
  }

  const result: NormText = {
    absolutePath: resolvedPath,
    normalized,
    lineCount,
    bom,
    originalEnding,
    hadUtf8DecodeErrors: file.hadUtf8DecodeErrors === true,
    endingCounts,
  };
  if (decoded.lines !== undefined) result.lines = decoded.lines;
  return result;
}

export async function readNormFile(
  path: string,
  cwd: string,
  options?: ReadNormOptions,
): Promise<NormFile> {
  const norm = await decodeNormText(path, cwd, options);
  const hashStore = options?.store ?? (await loadHashStore());
  const retired = new Set<string>();
  // Ref: docs/spec/content-addressed-line-identity-mvcc.md — mint the holder token here, at the decode site that computed the hash from `norm`'s own content, so downstream verification is a lookup.
  const snapshotHash = cacheKey(snapshotChecksumForHolder(norm, norm.normalized));
  const viewOut: { view?: import("../snapshot-lineage.js").LoadedSnapshotView } = {};
  const digestsOut: { canonHashes?: Uint32Array; rawHashes?: Uint32Array } = {};
  const lineIdsOut: { lineIds?: (number | null)[] } = {};
  const fileHashes = await defaultHashIdentity.hashesFor(norm.normalized, {
    path: norm.absolutePath,
    persist: options?.noPersist !== true,
    snapshotIO: snapshotIOFor(hashStore),
    retireLeases: true,
    retiredHashes: retired,
    snapshotHash,
    snapshotHashHolder: norm,
    snapshotViewOut: viewOut,
    digestsOut,
    lineIdsOut,
    ...(norm.lines !== undefined ? { lines: norm.lines } : {}),
  });
  return {
    ...norm,
    fileHashes,
    snapshotHash,
    ...(viewOut.view !== undefined ? { snapshotView: viewOut.view } : {}),
    ...(digestsOut.canonHashes !== undefined ? { canonHashes: digestsOut.canonHashes } : {}),
    ...(digestsOut.rawHashes !== undefined ? { rawHashes: digestsOut.rawHashes } : {}),
    ...(lineIdsOut.lineIds !== undefined ? { lineIds: lineIdsOut.lineIds } : {}),
    ...(retired.size > 0 ? { retiredHashes: [...retired] } : {}),
  };
}

export async function anchorWalkFor(
  normalized: string,
  absolutePath: string,
  options?: ReadNormOptions & {
    lines?: readonly string[];
    snapshotHash?: string;
    snapshotHashHolder?: SnapshotChecksumHolder;
    snapshotViewOut?: { view?: import("../snapshot-lineage.js").LoadedSnapshotView };
    digestsOut?: { canonHashes?: Uint32Array; rawHashes?: Uint32Array };
  },
): Promise<AnchorWalk> {
  const hashStore = options?.store ?? (await loadHashStore());
  return defaultHashIdentity.anchorsForWalk(normalized, {
    path: absolutePath,
    persist: options?.noPersist !== true,
    snapshotIO: snapshotIOFor(hashStore),
    ...(options?.snapshotHash !== undefined ? { snapshotHash: options.snapshotHash } : {}),
    ...(options?.snapshotHashHolder !== undefined
      ? { snapshotHashHolder: options.snapshotHashHolder }
      : {}),
    ...(options?.snapshotViewOut !== undefined ? { snapshotViewOut: options.snapshotViewOut } : {}),
    ...(options?.digestsOut !== undefined ? { digestsOut: options.digestsOut } : {}),
    ...(options?.lines !== undefined ? { lines: options.lines } : {}),
  });
}
