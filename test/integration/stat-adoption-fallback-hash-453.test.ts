/**
 * #453 round-1 P2: when `adoptStatSnapshotFor` fails, the unmatched fallback must key its
 * enrollment descriptor (and served-anchor recording) on the content hash, never the
 * stale stat snapshot hash of a different content version.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { stat, writeFile } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { setupIntegrationTest, withTempFile } from "../support/fixtures";
import { loadHashStore } from "../../src/hash-store";
import { statKeyOf } from "../../src/file-content/index.js";
import { snapshotHashFor } from "../../src/snapshot-store";
import * as hasher from "../../src/hashline/hasher.js";
import { anchorRows, getText } from "../support/fixtures";
import { lookupAnchorLine } from "../../src/served-session/anchor-line-map.js";
import { sessionKeyFor } from "../../src/served-session/session.js";

const checksumCalls = (hasher as unknown as { __checksumCalls: string[] }).__checksumCalls;

vi.mock("../../src/hashline/hasher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/hashline/hasher.js")>();
  const calls: string[] = [];
  return {
    ...actual,
    __checksumCalls: calls,
    contentChecksum: (content: string): string => {
      calls.push(content);
      return actual.contentChecksum(content);
    },
  };
});

const adoptMode = vi.hoisted(() => ({ mode: "false" as "false" | "throw" }));

vi.mock("../../src/snapshot-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/snapshot-store")>();
  return {
    ...actual,
    adoptStatSnapshotFor: async () => {
      if (adoptMode.mode === "throw") throw new Error("stat adoption exploded (test)");
      return false;
    },
  };
});

const CONTENT_A = "alpha\nbravo\ncharlie\ndelta\necho\n";
const CONTENT_B = "alpha\nbravo\nCHARLIE\nDELTA\nECHO\n";

describe("stat-adoption fallback hash (#453 round-1 P2)", () => {
  afterEach(() => {
    adoptMode.mode = "false";
  });
  it("keys the fallback descriptor and anchor recording on the content hash when adoption fails", async () => {
    await withTempFile("stat-fallback-hash.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await realpath(path);
      await readTool.execute("r0", { file: "stat-fallback-hash.txt" }, undefined, undefined, ctx);

      await writeFile(path, CONTENT_B);
      const store = await loadHashStore();
      const currentStatKey = statKeyOf(await stat(canonicalPath));
      store.db
        .prepare("UPDATE file_snapshots SET stat_key = ? WHERE snapshot_hash = ?")
        .run(currentStatKey, snapshotHashFor(CONTENT_A));

      const fallbackRead = await readTool.execute(
        "r1",
        { file: "stat-fallback-hash.txt", offset: 1, limit: 2 },
        undefined,
        undefined,
        ctx,
      );

      const rows = store.db
        .prepare("SELECT snapshot_hash FROM file_snapshots WHERE path = ?")
        .all(canonicalPath) as unknown as Array<{ snapshot_hash: string }>;
      expect(rows.map((row) => row.snapshot_hash)).toContain(snapshotHashFor(CONTENT_B));

      const leases = store.db
        .prepare(
          "SELECT DISTINCT served_snapshot_hash FROM served_leases WHERE file_path = ? AND retired_at IS NULL",
        )
        .all(canonicalPath) as unknown as Array<{ served_snapshot_hash: string }>;
      expect(leases.map((row) => row.served_snapshot_hash)).toContain(snapshotHashFor(CONTENT_B));

      const details = (fallbackRead as { details?: { snapshotId?: string } }).details;
      expect(details?.snapshotId).toBeUndefined();
      const epochRows = store.db
        .prepare(
          "SELECT epoch_id FROM served_session_meta WHERE file_path = ? AND epoch_id IS NOT NULL",
        )
        .all(canonicalPath) as unknown as Array<{ epoch_id: string }>;
      const epochIds = epochRows.map((row) => row.epoch_id).join("\n");
      expect(epochIds).toContain(snapshotHashFor(CONTENT_A).split(":")[2]!);
      expect(epochIds).not.toContain(snapshotHashFor(CONTENT_B));
    });
  });

  it("anchor-window read bounds content checksums: resolver mint plus boundary verifications (#453 round-3)", async () => {
    await withTempFile("stat-fallback-hash.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const first = await readTool.execute(
        "r0",
        { file: "stat-fallback-hash.txt" },
        undefined,
        undefined,
        ctx,
      );
      const anchor = anchorRows(getText(first))[0]!.split("│")[0]!;
      await writeFile(path, CONTENT_A);
      checksumCalls.length = 0;
      const windowed = await readTool.execute(
        "r1",
        {
          file: "stat-fallback-hash.txt",
          windows: [{ around_anchor: anchor, radius: 1 }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(windowed)).toContain(anchor);
      // Ref: docs/spec/content-addressed-line-identity-mvcc.md — resolver mint + prepareFile verification + walk lookup verification + fallback hashesFor lookup verification (#453 round-3).
      expect(checksumCalls.length).toBeLessThanOrEqual(4);
    });
  });

  it("a throwing adoptStatSnapshotFor leaves details.snapshotId absent and keys recording on the content hash", async () => {
    await withTempFile("stat-fallback-hash.txt", CONTENT_A, async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const canonicalPath = await realpath(path);
      await readTool.execute("r0", { file: "stat-fallback-hash.txt" }, undefined, undefined, ctx);

      await writeFile(path, CONTENT_B);
      const store = await loadHashStore();
      const currentStatKey = statKeyOf(await stat(canonicalPath));
      store.db
        .prepare("UPDATE file_snapshots SET stat_key = ? WHERE snapshot_hash = ?")
        .run(currentStatKey, snapshotHashFor(CONTENT_A));

      adoptMode.mode = "throw";
      const second = await readTool.execute(
        "r1",
        { file: "stat-fallback-hash.txt", offset: 1, limit: 2 },
        undefined,
        undefined,
        ctx,
      );

      const details = (second as { details?: { snapshotId?: string } }).details;
      expect(details?.snapshotId).toBeUndefined();
      const epochRows = store.db
        .prepare(
          "SELECT epoch_id FROM served_session_meta WHERE file_path = ? AND epoch_id IS NOT NULL",
        )
        .all(canonicalPath) as unknown as Array<{ epoch_id: string }>;
      const epochIds = epochRows.map((row) => row.epoch_id).join("\n");
      expect(epochIds).toContain(snapshotHashFor(CONTENT_A).split(":")[2]!);
      expect(epochIds).not.toContain(snapshotHashFor(CONTENT_B));
      const anchor = anchorRows(getText(second))[0]!.split("│")[0]!;
      expect(lookupAnchorLine(sessionKeyFor(ctx), canonicalPath, anchor)?.snapshot).toBe(
        snapshotHashFor(CONTENT_B),
      );
    });
  });
});
