/**
 * Issue #339: stored canon evidence is scoped to its full snapshot epoch, `CANON_VERSION:ANCHOR_GENERATION`.
 *
 * Each case plants one benign two-line snapshot, its lease and its stat stamp, then asks the snapshot
 * store and the lease source the question an edit or a read asks next. The prior-canon fixture keeps the
 * current anchor generation and records a line digest that equals the current digest of an externally
 * rewritten line, which is what a canon that folded interior whitespace stored. That evidence must
 * neither carry a `line_id` nor serve a lease nor adopt on stat identity; the same rows planted under
 * the current epoch still do all three.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store";
import { leaseSpanSource } from "../../src/mutation-engine/edit-source";
import {
  adoptStatSnapshotFor,
  findStatSnapshotFor,
  positionsByIdentity,
  snapshotHashFor,
  upsertSnapshot,
} from "../../src/snapshot-store";
import { initHasher, contentChecksum } from "../../src/hashline/hasher.js";
import { ANCHOR_GENERATION, CANON_VERSION, canonDigest } from "../../src/hashline/canon-epoch.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { splitLines } from "../../src/utils";
import { getWritableTempRoot } from "../support/fixtures";
import {
  snapshotIdByPathHash,
  snapshotLineageRowsByPathHash,
  updateSnapshotLineage,
} from "../support/lineage-fixture";

const PATH = "/canon-epoch-339/a.ts";
const SESSION = "session-339";
const SERVED = 'value="a b"\nconst plain=1;\n';
const REWRITTEN_LINE = 'value="ab"';
const REWRITTEN = `${REWRITTEN_LINE}\nconst plain=1;\n`;
const STAT_KEY = "stat-339";

const PRIOR_CANON = CANON_VERSION - 1;

beforeAll(async () => {
  await initHasher();
});

async function withStore(run: (store: HashStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await getWritableTempRoot(), "pi-canon-epoch-339-"));
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", dir);
  try {
    await run(await loadHashStore());
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}

interface Planted {
  snapshotHash: string;
  anchor: string;
  lineId: number;
}

/**
 * Commits `SERVED` under `canonVersion` with line 1 leased and the file version stat-stamped, then
 * records line 1's digest as the current digest of `REWRITTEN_LINE` — the evidence a canon that
 * folded interior whitespace would have stored for `value="a b"`.
 */
async function plantServed(store: HashStore, canonVersion: number): Promise<Planted> {
  const snapshotHash = `${canonVersion}:${ANCHOR_GENERATION}:${contentChecksum(SERVED)}`;
  const hashes = await lineHashes(SERVED, PATH);
  const anchor = hashes[0]!;
  upsertSnapshot(
    store,
    {
      path: PATH,
      snapshotHash: snapshotHashFor(SERVED),
      lineCount: splitLines(SERVED).length,
      hashes,
      content: SERVED,
    },
    { leases: { sessionKey: SESSION, rows: [{ position: 0, hash: anchor }] }, statKey: STAT_KEY },
  );
  // Ref: docs/adr/0013-anchor-identity-derives-from-raw-bytes.md — plant the prior-canon row by renaming after a current-epoch commit; upsertSnapshot now rejects foreign-epoch hashes.
  if (canonVersion !== CANON_VERSION) {
    store.db
      .prepare("UPDATE file_snapshots SET snapshot_hash = ? WHERE path = ? AND snapshot_hash = ?")
      .run(snapshotHash, PATH, snapshotHashFor(SERVED));
    store.db
      .prepare(
        "UPDATE served_leases SET served_snapshot_hash = ? WHERE file_path = ? AND served_snapshot_hash = ?",
      )
      .run(snapshotHash, PATH, snapshotHashFor(SERVED));
  }
  const snapshotId = snapshotIdByPathHash(store.db, PATH, snapshotHash)!;
  const lineId = snapshotLineageRowsByPathHash(store.db, PATH, snapshotHash)[0]!.lineId;
  const storedDigest = canonDigest(REWRITTEN_LINE);
  updateSnapshotLineage(store.db, snapshotId, (lines) =>
    lines.map((line, index) => (index === 0 ? { ...line, canonHash: Number(storedDigest) } : line)),
  );
  store.db
    .prepare("UPDATE served_leases SET canon_hash = ? WHERE file_path = ? AND anchor = ?")
    .run(storedDigest, PATH, anchor);
  return { snapshotHash, anchor, lineId };
}

function materializeRewritten(store: HashStore): { lineId: number; retiredAt: number | null } {
  upsertSnapshot(
    store,
    {
      path: PATH,
      snapshotHash: snapshotHashFor(REWRITTEN),
      lineCount: splitLines(REWRITTEN).length,
      hashes: ["AAAA", "BBBB"],
      content: REWRITTEN,
    },
    { retireLeases: true },
  );
  const lineId = snapshotLineageRowsByPathHash(store.db, PATH, snapshotHashFor(REWRITTEN))[0]!
    .lineId;
  const { retired_at: retiredAt } = store.db
    .prepare("SELECT retired_at FROM served_leases WHERE session_id = ? AND file_path = ?")
    .get(SESSION, PATH) as { retired_at: number | null };
  return { lineId, retiredAt };
}

describe("issue #339 — prior-canon evidence is fenced by the snapshot epoch", () => {
  it("does not carry a line_id from a prior-canon snapshot into the rewritten content", async () => {
    await withStore(async (store) => {
      const planted = await plantServed(store, PRIOR_CANON);

      expect(positionsByIdentity(store, PATH, REWRITTEN).get(planted.lineId)).toBeUndefined();

      const materialized = materializeRewritten(store);
      expect(materialized.lineId).not.toBe(planted.lineId);
      expect(materialized.retiredAt).not.toBeNull();
    });
  });

  it("does not honour a lease served under a prior canon", async () => {
    await withStore(async (store) => {
      const planted = await plantServed(store, PRIOR_CANON);

      const source = leaseSpanSource({
        store,
        sessionKey: SESSION,
        absolutePath: PATH,
        content: REWRITTEN,
      });

      expect(source.leaseFor(planted.anchor)).toBeUndefined();
      expect(source.rebasedLineOf(planted.lineId)).toBeUndefined();
    });
  });

  it("does not adopt a prior-canon snapshot on stat identity", async () => {
    await withStore(async (store) => {
      const planted = await plantServed(store, PRIOR_CANON);

      expect(await findStatSnapshotFor(PATH, STAT_KEY)).toBeUndefined();
      expect(
        await adoptStatSnapshotFor(
          { path: PATH, statKey: STAT_KEY, snapshotHash: planted.snapshotHash },
          { leases: { sessionKey: SESSION, rows: [{ position: 0, hash: planted.anchor }] } },
        ),
      ).toBe(false);
    });
  });
});

describe("issue #339 — matching-epoch evidence keeps its identity", () => {
  it("carries the line_id from a current-epoch snapshot whose stored digest pairs", async () => {
    await withStore(async (store) => {
      const planted = await plantServed(store, CANON_VERSION);
      expect(planted.snapshotHash).toBe(snapshotHashFor(SERVED));

      expect(positionsByIdentity(store, PATH, REWRITTEN).get(planted.lineId)).toBe(1);

      const materialized = materializeRewritten(store);
      expect(materialized.lineId).toBe(planted.lineId);
      expect(materialized.retiredAt).toBeNull();
    });
  });

  it("honours a lease served under the current epoch", async () => {
    await withStore(async (store) => {
      const planted = await plantServed(store, CANON_VERSION);

      const source = leaseSpanSource({
        store,
        sessionKey: SESSION,
        absolutePath: PATH,
        content: REWRITTEN,
      });

      expect(source.leaseFor(planted.anchor)).toMatchObject({
        lineId: planted.lineId,
        servedSnapshotHash: planted.snapshotHash,
        retiredAt: null,
      });
      expect(source.rebasedLineOf(planted.lineId)).toBe(1);
    });
  });

  it("adopts a current-epoch snapshot on stat identity", async () => {
    await withStore(async (store) => {
      const planted = await plantServed(store, CANON_VERSION);

      expect((await findStatSnapshotFor(PATH, STAT_KEY))?.snapshotHash).toBe(planted.snapshotHash);
      expect(
        await adoptStatSnapshotFor(
          { path: PATH, statKey: STAT_KEY, snapshotHash: planted.snapshotHash },
          { leases: { sessionKey: SESSION, rows: [{ position: 0, hash: planted.anchor }] } },
        ),
      ).toBe(true);
    });
  });
});
