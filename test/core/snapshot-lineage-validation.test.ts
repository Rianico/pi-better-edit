/**
 * Packed lineage BLOBs are untrusted after a write: every reader validates exact
 * `line_count * 16` length and production anchor spellings before decoding. Truncated, extended
 * and forged blobs must fail closed on identity lookup, pairing, lease grant and lease retirement.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store";
import {
  anchorsForSnapshotHash,
  getSnapshot,
  latestLineageFor,
  lineIdsByLine,
  positionsByIdentity,
  snapshotHashFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { createSessionHandle, loadLeases } from "../../src/served-session/session.js";
import { retireAbsentLeases } from "../../src/served-session/session.js";
import {
  decodeSnapshotLineage,
  decodeSnapshotLineageAnchors,
  decodeSnapshotLineageIds,
  decodeSnapshotLineageRange,
  encodeSnapshotLineageColumns,
  snapshotLineageLineIdsPresent,
  validateSnapshotLineageBlob,
} from "../../src/snapshot-lineage.js";
import { initHasher } from "../../src/hashline/hasher";
import { canonDigestU32, rawDigestU32 } from "../../src/hashline/hash-identity.js";
import { getWritableTempRoot } from "../support/fixtures";

const CONTENT = "alpha\nbravo\ncharlie\n";
const ANCHORS = ["Ab12", "Cd34", "Ef56"];
const LINE_IDS = [11, 22, 33];

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-lineage-validation-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run(home);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

interface SeededSnapshot {
  path: string;
  snapshotId: number;
  blob: Uint8Array;
}

function seedSnapshot(store: HashStore, path: string): SeededSnapshot {
  upsertSnapshot(store, {
    path,
    snapshotHash: snapshotHashFor(CONTENT),
    lineCount: 3,
    hashes: ANCHORS,
    content: CONTENT,
    lineIds: LINE_IDS,
  });
  const row = store.db
    .prepare("SELECT snapshot_id, lineage FROM file_snapshots WHERE path = ?")
    .get(path) as { snapshot_id: number; lineage: Uint8Array };
  return { path, snapshotId: row.snapshot_id, blob: row.lineage };
}

function writeBlob(store: HashStore, snapshotId: number, blob: Uint8Array | null): void {
  store.db
    .prepare("UPDATE file_snapshots SET lineage = ? WHERE snapshot_id = ?")
    .run(blob, snapshotId);
}

function truncatedBlob(blob: Uint8Array): Uint8Array {
  return blob.slice(0, blob.length - 1);
}

function extendedBlob(blob: Uint8Array): Uint8Array {
  const extended = new Uint8Array(blob.length + 16);
  extended.set(blob);
  extended.set(blob.subarray(0, 16), blob.length);
  return extended;
}

function forgedBlob(blob: Uint8Array, mutate: (bytes: Uint8Array) => void): Uint8Array {
  const forged = blob.slice();
  mutate(forged);
  return forged;
}

function snapshotCount(store: HashStore, path: string): number {
  return (
    store.db.prepare("SELECT COUNT(*) AS n FROM file_snapshots WHERE path = ?").get(path) as {
      n: number;
    }
  ).n;
}

describe("packed snapshot lineage blob validation", () => {
  it("validates exact length and production anchor spellings", () => {
    const blob = seedBlob();
    expect(validateSnapshotLineageBlob(blob, 3)).toBe(blob);
    expect(validateSnapshotLineageBlob(truncatedBlob(blob), 3)).toBeNull();
    expect(validateSnapshotLineageBlob(extendedBlob(blob), 3)).toBeNull();
    expect(validateSnapshotLineageBlob(blob, 2)).toBeNull();

    const badSecondAnchor = forgedBlob(blob, (bytes) => {
      bytes[16 + 12 + 1] = 0x21;
    });
    expect(validateSnapshotLineageBlob(badSecondAnchor, 3)).toBeNull();

    const badFlaggedFirstAnchor = forgedBlob(blob, (bytes) => {
      bytes[12] = 0x80 | 0x21;
    });
    expect(validateSnapshotLineageBlob(badFlaggedFirstAnchor, 3)).toBeNull();
  });

  it("rejects partial trailing records in decoders instead of silently flooring", () => {
    const partial = new Uint8Array(17);
    expect(() => decodeSnapshotLineage(partial)).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageRange(partial, 1, 1)).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageAnchors(partial)).toThrow(/not a multiple of 16/);
    expect(() => decodeSnapshotLineageIds(partial)).toThrow(/not a multiple of 16/);
  });

  it("does not scan lineage records past line_count", () => {
    const blob = encodeSnapshotLineageColumns(["AAAA", "BBBB"], [11, 22], [1, 2], [3, 4]);
    expect(snapshotLineageLineIdsPresent(blob, 1, new Set([22]))).toEqual(new Set());
    expect(snapshotLineageLineIdsPresent(blob, 2, new Set([22]))).toEqual(new Set([22]));
    expect(snapshotLineageLineIdsPresent(blob.subarray(0, 17), 1, new Set([11]))).toEqual(
      new Set(),
    );
  });
});

function seedBlob(): Uint8Array {
  return encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
}

describe("packed snapshot lineage read validation", () => {
  it("serves latest lineage with numeric uint32 canon and raw digests", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const seeded = seedSnapshot(store, "/validation/numeric.ts");
      const latest = latestLineageFor(store, seeded.path);
      expect(latest).toBeDefined();
      expect(latest!.map((row) => row.canonHash)).toEqual([
        canonDigestU32("alpha"),
        canonDigestU32("bravo"),
        canonDigestU32("charlie"),
      ]);
      expect(latest!.map((row) => row.rawHash)).toEqual([
        rawDigestU32("alpha"),
        rawDigestU32("bravo"),
        rawDigestU32("charlie"),
      ]);
    });
  });

  it.each([
    ["truncated", truncatedBlob],
    ["extended", extendedBlob],
    ["forged non-ALPHA byte", (blob: Uint8Array) => forgedBlob(blob, (b) => (b[12 + 2] = 0x7e))],
    ["forged flagged byte0", (blob: Uint8Array) => forgedBlob(blob, (b) => (b[12] = 0x80 | 0x21))],
  ] as const)(
    "treats a %s blob as no lineage for lookup, identities, and pairing",
    async (_label, corrupt) => {
      await withTempHome(async () => {
        const store = await loadHashStore();
        const seeded = seedSnapshot(store, "/validation/reads.ts");
        writeBlob(store, seeded.snapshotId, corrupt(seeded.blob));

        expect(latestLineageFor(store, seeded.path)).toBeUndefined();
        expect(positionsByIdentity(store, seeded.path, CONTENT)).toEqual(new Map());
        expect(lineIdsByLine(store, seeded.path, CONTENT)).toEqual([null, null, null]);
        expect(positionsByIdentity(store, seeded.path, "alpha\nbravo\ncharlie\ndelta\n")).toEqual(
          new Map(),
        );
        expect(lineIdsByLine(store, seeded.path, "alpha\nbravo\ncharlie\ndelta\n")).toEqual([
          null,
          null,
          null,
          null,
        ]);
        expect(await anchorsForSnapshotHash(seeded.path, snapshotHashFor(CONTENT))).toBeUndefined();
      });
    },
  );

  it("deletes a corrupt snapshot on getSnapshot delete policy and retains it on keep policy", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const deleting = seedSnapshot(store, "/validation/delete.ts");
      writeBlob(store, deleting.snapshotId, truncatedBlob(deleting.blob));
      expect(getSnapshot(store, deleting.path, CONTENT)).toBeUndefined();
      expect(snapshotCount(store, deleting.path)).toBe(0);

      const keeping = seedSnapshot(store, "/validation/keep.ts");
      writeBlob(store, keeping.snapshotId, extendedBlob(keeping.blob));
      expect(getSnapshot(store, keeping.path, CONTENT, "keep")).toBeUndefined();
      expect(snapshotCount(store, keeping.path)).toBe(1);
    });
  });

  it("fails closed on lease grant when the served snapshot blob is invalid", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const seeded = seedSnapshot(store, "/validation/grant.ts");
      const sessionKey = "session-grant";
      const rows = ANCHORS.map((hash, position) => ({ position, hash }));
      const handle = createSessionHandle(sessionKey, seeded.path, store);

      writeBlob(
        store,
        seeded.snapshotId,
        forgedBlob(seeded.blob, (bytes) => {
          bytes[12 + 3] = 0x21;
        }),
      );
      await handle.recordLeases(rows, snapshotHashFor(CONTENT));
      expect(loadLeases(store, sessionKey, seeded.path)).toEqual([]);

      writeBlob(store, seeded.snapshotId, seeded.blob);
      await handle.recordLeases(rows, snapshotHashFor(CONTENT));
      expect(loadLeases(store, sessionKey, seeded.path).map((lease) => lease.anchor)).toEqual(
        ANCHORS,
      );
    });
  });

  it("retires every active lease when the authoritative lineage blob is invalid", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const seeded = seedSnapshot(store, "/validation/retire.ts");
      const sessionKey = "session-retire";
      const rows = ANCHORS.map((hash, position) => ({ position, hash }));
      await createSessionHandle(sessionKey, seeded.path, store).recordLeases(
        rows,
        snapshotHashFor(CONTENT),
      );
      expect(
        loadLeases(store, sessionKey, seeded.path).every((lease) => lease.retired_at === null),
      ).toBe(true);

      writeBlob(store, seeded.snapshotId, extendedBlob(seeded.blob));
      retireAbsentLeases(store.db, seeded.path, seeded.snapshotId, Date.now());

      const leases = loadLeases(store, sessionKey, seeded.path);
      expect(leases).toHaveLength(3);
      expect(leases.every((lease) => lease.retired_at !== null)).toBe(true);
    });
  });
});
