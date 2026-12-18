/**
 * Packed snapshot lineage: one fixed-width 16-byte record per line — `line_id` (uint32 LE),
 * `canon_hash` (uint32 LE), `raw_hash` (uint32 LE), and four ASCII anchor bytes. The high bit of
 * the anchor's first byte records an absent legacy `raw_hash` (no raw evidence), keeping every
 * record exactly 16 bytes. Once written, one snapshot's records are immutable; readers decode only
 * the slice they need.
 */
import type { DatabaseSync } from "node:sqlite";

export const SNAPSHOT_LINEAGE_BYTES_PER_LINE = 16;

const ANCHOR_OFFSET = 12;
const NO_RAW_HASH_BIT = 0x80;

export interface SnapshotLineageLine {
  lineId: number;
  canonHash: number;
  rawHash: number | null;
  anchor: string;
}

export interface DecodedSnapshotLineageLine extends SnapshotLineageLine {
  lineNumber: number;
}

export interface DecodedSnapshotLineageId {
  lineNumber: number;
  lineId: number;
}

function asBytes(blob: Uint8Array | ArrayBuffer | null | undefined): Uint8Array {
  if (blob === null || blob === undefined) return new Uint8Array(0);
  if (blob instanceof Uint8Array) return blob;
  return new Uint8Array(blob);
}

function requireUint32(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} must be a uint32, got ${String(value)}`);
  }
  return value >>> 0;
}

function anchorBytes(anchor: string): number[] {
  if (anchor.length !== 4) {
    throw new Error(`anchor must be 4 ASCII characters, got ${JSON.stringify(anchor)}`);
  }
  const bytes: number[] = [];
  for (let index = 0; index < 4; index++) {
    const code = anchor.charCodeAt(index);
    if (code > 0x7f) {
      throw new Error(`anchor must be ASCII, got ${JSON.stringify(anchor)}`);
    }
    bytes.push(code);
  }
  return bytes;
}

function writeAnchorBytes(anchor: string, bytes: Uint8Array, offset: number): void {
  if (anchor.length !== 4) {
    throw new Error(`anchor must be 4 ASCII characters, got ${JSON.stringify(anchor)}`);
  }
  for (let index = 0; index < 4; index++) {
    const code = anchor.charCodeAt(index);
    if (code > 0x7f) {
      throw new Error(`anchor must be ASCII, got ${JSON.stringify(anchor)}`);
    }
    bytes[offset + index] = code;
  }
}

export function encodeSnapshotLineageColumns(
  anchors: readonly string[],
  lineIds: ArrayLike<number>,
  canonHashes: ArrayLike<number>,
  rawHashes: ArrayLike<number> | null,
): Uint8Array {
  const bytes = new Uint8Array(anchors.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < anchors.length; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    view.setUint32(offset, requireUint32(lineIds[index]!, "lineId"), true);
    view.setUint32(offset + 4, requireUint32(canonHashes[index]!, "canonHash"), true);
    const rawHash = rawHashes === null ? null : requireUint32(rawHashes[index]!, "rawHash");
    view.setUint32(offset + 8, rawHash ?? 0, true);
    writeAnchorBytes(anchors[index]!, bytes, offset + ANCHOR_OFFSET);
    if (rawHash === null) bytes[offset + ANCHOR_OFFSET]! |= NO_RAW_HASH_BIT;
  }
  return bytes;
}

export function snapshotLineageLineIdsPresent(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  ids: ReadonlySet<number>,
): Set<number> {
  const found = new Set<number>();
  if (ids.size === 0) return found;
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = lineCountOf(bytes);
  for (let index = 0; index < count; index++) {
    const id = view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE, true);
    if (ids.has(id)) found.add(id);
  }
  return found;
}

export function encodeSnapshotLineage(lines: readonly SnapshotLineageLine[]): Uint8Array {
  const bytes = new Uint8Array(lines.length * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
    view.setUint32(offset, requireUint32(line.lineId, "lineId"), true);
    view.setUint32(offset + 4, requireUint32(line.canonHash, "canonHash"), true);
    const rawHash = line.rawHash === null ? null : requireUint32(line.rawHash, "rawHash");
    view.setUint32(offset + 8, rawHash ?? 0, true);
    const anchor = anchorBytes(line.anchor);
    bytes[offset + ANCHOR_OFFSET] = anchor[0]! | (rawHash === null ? NO_RAW_HASH_BIT : 0);
    bytes[offset + ANCHOR_OFFSET + 1] = anchor[1]!;
    bytes[offset + ANCHOR_OFFSET + 2] = anchor[2]!;
    bytes[offset + ANCHOR_OFFSET + 3] = anchor[3]!;
  }
  return bytes;
}

function decodeLine(
  bytes: Uint8Array,
  view: DataView,
  lineNumber: number,
  offset: number,
): DecodedSnapshotLineageLine {
  const firstAnchorByte = bytes[offset + ANCHOR_OFFSET]!;
  const rawMissing = (firstAnchorByte & NO_RAW_HASH_BIT) !== 0;
  return {
    lineNumber,
    lineId: view.getUint32(offset, true),
    canonHash: view.getUint32(offset + 4, true),
    rawHash: rawMissing ? null : view.getUint32(offset + 8, true),
    anchor: String.fromCharCode(
      firstAnchorByte & 0x7f,
      bytes[offset + ANCHOR_OFFSET + 1]!,
      bytes[offset + ANCHOR_OFFSET + 2]!,
      bytes[offset + ANCHOR_OFFSET + 3]!,
    ),
  };
}

function lineCountOf(bytes: Uint8Array): number {
  return Math.floor(bytes.byteLength / SNAPSHOT_LINEAGE_BYTES_PER_LINE);
}

export function decodeSnapshotLineage(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = lineCountOf(bytes);
  const lines: DecodedSnapshotLineageLine[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    lines[index] = decodeLine(bytes, view, index + 1, index * SNAPSHOT_LINEAGE_BYTES_PER_LINE);
  }
  return lines;
}

export function decodeSnapshotLineageRange(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  fromLine: number,
  toLine: number,
): DecodedSnapshotLineageLine[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = lineCountOf(bytes);
  const start = Math.max(1, fromLine);
  const end = Math.min(count, toLine);
  if (start > end) return [];
  const lines: DecodedSnapshotLineageLine[] = Array.from({ length: end - start + 1 });
  for (let lineNumber = start; lineNumber <= end; lineNumber++) {
    lines[lineNumber - start] = decodeLine(
      bytes,
      view,
      lineNumber,
      (lineNumber - 1) * SNAPSHOT_LINEAGE_BYTES_PER_LINE,
    );
  }
  return lines;
}

export function decodeSnapshotLineageAnchors(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): string[] {
  const bytes = asBytes(blob);
  const count = lineCountOf(bytes);
  const anchors: string[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    const offset = index * SNAPSHOT_LINEAGE_BYTES_PER_LINE + ANCHOR_OFFSET;
    anchors[index] = String.fromCharCode(
      bytes[offset]! & 0x7f,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
  }
  return anchors;
}

export function decodeSnapshotLineageIds(
  blob: Uint8Array | ArrayBuffer | null | undefined,
): DecodedSnapshotLineageId[] {
  const bytes = asBytes(blob);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = lineCountOf(bytes);
  const ids: DecodedSnapshotLineageId[] = Array.from({ length: count });
  for (let index = 0; index < count; index++) {
    ids[index] = {
      lineNumber: index + 1,
      lineId: view.getUint32(index * SNAPSHOT_LINEAGE_BYTES_PER_LINE, true),
    };
  }
  return ids;
}

export function snapshotLineageByteLengthMatches(
  blob: Uint8Array | ArrayBuffer | null | undefined,
  lineCount: number,
): boolean {
  return asBytes(blob).byteLength === Math.max(0, lineCount) * SNAPSHOT_LINEAGE_BYTES_PER_LINE;
}

function parseLegacyDigest(value: unknown): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`legacy lineage digest must be a decimal uint32 string, got ${String(value)}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new Error(`legacy lineage digest out of uint32 range: ${value}`);
  }
  return parsed >>> 0;
}

function isTransaction(db: DatabaseSync): boolean {
  // SAFETY: node:sqlite exposes `isTransaction` at runtime although DatabaseSync's public type omits it.
  return (db as unknown as { isTransaction?: boolean }).isTransaction === true;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return row?.name === table;
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((row) => row.name === column);
}

interface LegacyLineageRow {
  snapshot_id: number;
  line_number: number;
  line_id: number;
  canon_hash: unknown;
  raw_hash: unknown;
  anchor: unknown;
}

/**
 * Transactional, idempotent migration from the row-oriented `line_lineage` table to one packed
 * `file_snapshots.lineage` blob per committed snapshot. A failure rolls back both the column and
 * the legacy table, leaving the old store usable.
 */
export function migrateLineageToPackedColumns(db: DatabaseSync): void {
  if (!tableExists(db, "file_snapshots")) return;
  if (!tableExists(db, "line_lineage") && columnExists(db, "file_snapshots", "lineage")) {
    return;
  }

  const ownedTransaction = !isTransaction(db);
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const legacyExists = tableExists(db, "line_lineage");
    if (!columnExists(db, "file_snapshots", "lineage")) {
      // pi-lens-ignore: sql-injection -- fixed identifier; no external input
      db.exec("ALTER TABLE file_snapshots ADD COLUMN lineage BLOB");
    }
    if (!legacyExists) {
      const nullRows = db
        .prepare("SELECT snapshot_id FROM file_snapshots WHERE lineage IS NULL")
        .all() as { snapshot_id: number }[];
      const empty = encodeSnapshotLineage([]);
      const update = db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?");
      for (const row of nullRows) update.run(empty, row.snapshot_id);
      if (ownedTransaction) db.exec("COMMIT");
      return;
    }
    const legacyColumnExists = columnExists(db, "line_lineage", "raw_hash");
    const selectRows = legacyColumnExists
      ? db.prepare(
          "SELECT snapshot_id, line_number, line_id, canon_hash, raw_hash, anchor " +
            "FROM line_lineage ORDER BY snapshot_id ASC, line_number ASC",
        )
      : db.prepare(
          "SELECT snapshot_id, line_number, line_id, canon_hash, NULL AS raw_hash, anchor " +
            "FROM line_lineage ORDER BY snapshot_id ASC, line_number ASC",
        );
    const nullSnapshots = db
      .prepare("SELECT snapshot_id FROM file_snapshots WHERE lineage IS NULL")
      .all() as { snapshot_id: number }[];
    const pending = new Set(nullSnapshots.map((row) => row.snapshot_id));
    const update = db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?");
    if (pending.size > 0) {
      let currentSnapshot: number | undefined;
      let lines: SnapshotLineageLine[] = [];
      const flush = (): void => {
        if (currentSnapshot === undefined || !pending.has(currentSnapshot)) {
          lines = [];
          return;
        }
        update.run(encodeSnapshotLineage(lines), currentSnapshot);
        pending.delete(currentSnapshot);
        lines = [];
      };
      for (const raw of selectRows.iterate() as Iterable<LegacyLineageRow>) {
        if (currentSnapshot !== undefined && raw.snapshot_id !== currentSnapshot) {
          flush();
        }
        currentSnapshot = raw.snapshot_id;
        if (!pending.has(currentSnapshot)) continue;
        if (typeof raw.anchor !== "string") {
          throw new Error(
            `legacy lineage row ${raw.snapshot_id}/${raw.line_number} has a non-text anchor`,
          );
        }
        lines.push({
          lineId: requireUint32(raw.line_id, "line_id"),
          canonHash: parseLegacyDigest(raw.canon_hash),
          rawHash: raw.raw_hash === null ? null : parseLegacyDigest(raw.raw_hash),
          anchor: raw.anchor,
        });
      }
      flush();
      const empty = encodeSnapshotLineage([]);
      for (const snapshotId of pending) update.run(empty, snapshotId);
    }
    db.exec("DROP TABLE line_lineage");
    if (ownedTransaction) db.exec("COMMIT");
  } catch (error) {
    if (ownedTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {}
    }
    throw error;
  }
}
