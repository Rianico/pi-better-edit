/**
 * SAFETY: served-session/mirror-migration — the one-time legacy served-mirror migration (#455),
 * called only on the stamp-due slow path. Lives with the served-session codecs it rewrites
 * (mirror-codec payloads bound to snapshot lineage), not in hash-store's schema build.
 */
import type { DatabaseSync } from "node:sqlite";
import { ANCHOR_GENERATION } from "../hashline/hash-identity.js";
import {
  resolveSnapshotLineageBytes,
  snapshotLineageDedupedMirrorEquals,
} from "../snapshot-lineage.js";
import { tableColumns } from "../store-kernel/schema.js";
import { withTransaction } from "../store-kernel/transaction.js";
import { encodeSpansPayload, parseLegacyServedList } from "./mirror-codec.js";

/**
 * SAFETY: the one-time served-mirror migration (#455), called only on the stamp-due slow path, so
 * a re-opened upgraded store performs zero rewrite work. Legacy JSON-array rows become spans rows
 * losslessly to dense when a committed snapshot for the path carries exactly the row's
 * duplicate-resolved lineage, else to spans where the spans payload is smaller; rows neither
 * (or that do not parse) stay legacy-readable and convert lazily on their next write.
 * rows, so a crash mid-migration re-runs idempotently on the next slow open.
 */
export function migrateLegacyServedMirrors(db: DatabaseSync): void {
  if (!tableColumns(db, "served_session_meta").has("mirror_mode")) return;
  // SAFETY: node:sqlite returns untyped rows; the SELECT lists exactly these columns.
  const rows = db
    .prepare(
      "SELECT session_id, file_path, hashes FROM served_session_meta " +
        "WHERE mirror_mode IS NULL AND hashes IS NOT NULL",
    )
    .all() as unknown as { session_id: string; file_path: string; hashes: string }[];
  if (rows.length === 0) return;
  const update = db.prepare(
    "UPDATE served_session_meta SET hashes = ?, mirror_mode = 'spans', " +
      "mirror_snapshot_id = NULL, mirror_snapshot_hash = NULL " +
      "WHERE session_id = ? AND file_path = ? AND mirror_mode IS NULL AND hashes = ?",
  );
  const denseUpdate = db.prepare(
    "UPDATE served_session_meta SET hashes = NULL, mirror_mode = 'dense', " +
      "mirror_snapshot_id = ?, mirror_snapshot_hash = ? " +
      "WHERE session_id = ? AND file_path = ? AND mirror_mode IS NULL AND hashes = ?",
  );
  const snapshotsForPath = tableColumns(db, "file_snapshots").has("lineage")
    ? db.prepare(
        "SELECT snapshot_id, snapshot_hash, lineage, lineage_mode, line_count FROM file_snapshots " +
          "WHERE path = ? AND committed = 1 AND anchor_generation = ? ORDER BY created_at DESC",
      )
    : undefined;
  withTransaction(
    db,
    () => {
      for (const row of rows) {
        const parsed = parseLegacyServedList(row.hashes);
        if (parsed === undefined) continue;
        let bound = false;
        if (snapshotsForPath !== undefined && parsed.length > 0) {
          // SAFETY: node:sqlite returns untyped rows; the SELECT lists exactly these columns.
          const candidates = snapshotsForPath.all(row.file_path, ANCHOR_GENERATION) as unknown as {
            snapshot_id: number;
            snapshot_hash: string;
            lineage: Uint8Array | null;
            lineage_mode: string | null;
            line_count: number;
          }[];
          for (const candidate of candidates) {
            const candidateBytes =
              candidate.line_count === parsed.length
                ? resolveSnapshotLineageBytes(
                    db,
                    candidate.lineage_mode,
                    candidate.lineage,
                    candidate.line_count,
                  )
                : null;
            if (
              candidateBytes !== null &&
              snapshotLineageDedupedMirrorEquals(candidateBytes, parsed)
            ) {
              denseUpdate.run(
                candidate.snapshot_id,
                candidate.snapshot_hash,
                row.session_id,
                row.file_path,
                row.hashes,
              );
              bound = true;
              break;
            }
          }
        }
        if (bound) continue;
        const payload = encodeSpansPayload(parsed);
        if (payload.length >= row.hashes.length) continue;
        update.run(payload, row.session_id, row.file_path, row.hashes);
      }
    },
    {
      scope: "hash-store",
      rollbackMessage: "[hash-store] failed to rollback served-mirror migration:",
    },
  );
}
