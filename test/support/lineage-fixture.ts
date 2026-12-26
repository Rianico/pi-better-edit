import type { DatabaseSync } from "node:sqlite";
import {
  decodeSnapshotLineage,
  encodeSnapshotLineageColumns,
  persistLineageChunks,
  resolveSnapshotLineageBytes,
  type DecodedSnapshotLineageLine,
} from "../../src/snapshot-lineage.js";

export type SnapshotLineageLine = {
  lineId: number;
  canonHash: number;
  rawHash: number | null;
  anchor: string;
};

export type FixtureLineageInput = {
  lineId: number;
  canonHash?: number | string;
  rawHash?: number | string | null;
  anchor: string;
};

export function fixtureU32(value: number | string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new Error(`not a uint32 fixture value: ${String(value)}`);
  }
  return parsed >>> 0;
}

function encodeFixtureLines(lines: readonly SnapshotLineageLine[]): Uint8Array {
  return encodeSnapshotLineageColumns(
    lines.map((line) => line.anchor),
    lines.map((line) => line.lineId),
    lines.map((line) => line.canonHash),
    lines.map((line) => line.rawHash),
  );
}

export function fixtureLineageBytes(lines: readonly FixtureLineageInput[]): Uint8Array {
  return encodeSnapshotLineageColumns(
    lines.map((line) => line.anchor),
    lines.map((line) => line.lineId),
    lines.map((line) => fixtureU32(line.canonHash ?? 0)),
    lines.map((line) => (line.rawHash === null ? null : fixtureU32(line.rawHash ?? 0))),
  );
}

export function fixtureLineageFromAnchors(
  anchors: readonly string[],
  options: {
    lineIds?: readonly number[];
    canonHashes?: readonly (number | string)[];
    rawHashes?: readonly (number | string | null)[];
  } = {},
): Uint8Array {
  return fixtureLineageBytes(
    anchors.map((anchor, index) => ({
      lineId: options.lineIds?.[index] ?? index + 1,
      canonHash: options.canonHashes?.[index] ?? 0,
      rawHash: options.rawHashes?.[index] ?? 0,
      anchor,
    })),
  );
}

export function insertFileSnapshot(
  db: DatabaseSync,
  row: {
    path: string;
    snapshotHash: string;
    lineCount: number;
    createdAt: number;
    lineage?: Uint8Array | null;
    committed?: number;
    anchorGeneration?: number;
  },
): number {
  const result = db
    .prepare(
      "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, anchor_generation, lineage) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      row.path,
      row.snapshotHash,
      row.lineCount,
      row.createdAt,
      row.committed ?? 1,
      row.anchorGeneration ?? 2,
      row.lineage ?? fixtureLineageBytes([]),
    );
  return Number(result.lastInsertRowid);
}

export function snapshotLineageBlob(db: DatabaseSync, snapshotId: number): Uint8Array | null {
  const row = db
    .prepare("SELECT lineage, lineage_mode, line_count FROM file_snapshots WHERE snapshot_id = ?")
    .get(snapshotId) as
    | { lineage?: Uint8Array | null; lineage_mode?: string | null; line_count?: number }
    | undefined;
  if (row === undefined) return null;
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456 — chunked resolution failure returns null here, never the raw manifest bytes (decoders must not read a manifest as packed lineage).
  return (
    resolveSnapshotLineageBytes(
      db,
      row.lineage_mode ?? null,
      row.lineage ?? null,
      row.line_count ?? 0,
    ) ?? null
  );
}

export function snapshotLineageRows(
  db: DatabaseSync,
  snapshotId: number,
): DecodedSnapshotLineageLine[] {
  return decodeSnapshotLineage(snapshotLineageBlob(db, snapshotId));
}

export function snapshotIdByPathHash(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
): number | undefined {
  const row = db
    .prepare(
      "SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ? ORDER BY snapshot_id DESC LIMIT 1",
    )
    .get(path, snapshotHash) as { snapshot_id: number } | undefined;
  return row?.snapshot_id;
}

export function snapshotLineageRowsByPathHash(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
): DecodedSnapshotLineageLine[] {
  const snapshotId = snapshotIdByPathHash(db, path, snapshotHash);
  return snapshotId === undefined ? [] : snapshotLineageRows(db, snapshotId);
}

export function updateSnapshotLineage(
  db: DatabaseSync,
  snapshotId: number,
  update: (lines: DecodedSnapshotLineageLine[]) => readonly SnapshotLineageLine[],
): void {
  const current = snapshotLineageRows(db, snapshotId);
  const packed = encodeFixtureLines(update(current));
  const row = db
    .prepare("SELECT lineage_mode FROM file_snapshots WHERE snapshot_id = ?")
    .get(snapshotId) as { lineage_mode?: string | null } | undefined;
  if (row?.lineage_mode === "chunked") {
    const manifest = persistLineageChunks(db, packed);
    db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?").run(
      manifest,
      snapshotId,
    );
  } else {
    db.prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?").run(
      packed,
      snapshotId,
    );
  }
}

export function updatePathHashLineage(
  db: DatabaseSync,
  path: string,
  snapshotHash: string,
  update: (lines: DecodedSnapshotLineageLine[]) => readonly SnapshotLineageLine[],
): void {
  const snapshotId = snapshotIdByPathHash(db, path, snapshotHash);
  if (snapshotId === undefined) throw new Error(`no snapshot for ${path} ${snapshotHash}`);
  updateSnapshotLineage(db, snapshotId, update);
}
