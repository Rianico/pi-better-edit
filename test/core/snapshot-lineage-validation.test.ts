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
  decodeSnapshotLineageLines,
  decodeSnapshotLineageLinesIn,
  decodeSnapshotLineageRange,
  bindCheckedSnapshotLineage,
  decodeSnapshotLineageValidated,
  encodeAndBindCheckedSnapshotLineageColumns,
  encodeCheckedSnapshotLineageColumns,
  encodeSnapshotLineageColumns,
  prepareSnapshotLineage,
  snapshotLineageLineIdsPresent,
  snapshotLineageLineIdsPresentIn,
  validateSnapshotLineageBlob,
  validatedSnapshotLineageMatches,
  anchorWordOf,
  snapshotLineageAnchorWords,
  type ValidatedSnapshotLineage,
} from "../../src/snapshot-lineage.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { canonDigestU32, rawDigestU32 } from "../../src/hashline/canon-epoch.js";
import { getWritableTempRoot } from "../support/fixtures";
import { snapshotLineageBlob } from "../support/lineage-fixture";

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
    .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
    .get(path) as { snapshot_id: number };
  const blob = snapshotLineageBlob(store.db, row.snapshot_id);
  if (blob === null) throw new Error("seeded snapshot lineage missing");
  return { path, snapshotId: row.snapshot_id, blob };
}

function writeBlob(store: HashStore, snapshotId: number, blob: Uint8Array | null): void {
  // Ref: https://github.com/Rianico/pi-better-edit/issues/456
  store.db
    .prepare("UPDATE file_snapshots SET lineage = ?, lineage_mode = NULL WHERE snapshot_id = ?")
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

  it("still rejects a tampered anchor after every requested id was matched", () => {
    const blob = encodeSnapshotLineageColumns(
      ["AAAA", "BBBB", "CCCC", "DDDD"],
      [11, 22, 33, 44],
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    );
    expect(snapshotLineageLineIdsPresent(blob, 4, new Set([11, 22]))).toEqual(new Set([11, 22]));
    const tampered = forgedBlob(blob, (bytes) => {
      bytes[3 * 16 + 12 + 1] = 0x21;
    });
    expect(snapshotLineageLineIdsPresent(tampered, 4, new Set([11, 22]))).toEqual(new Set());
  });

  it("decodes requested line numbers in ascending unique order and rejects partial records", () => {
    const blob = seedBlob();
    expect(decodeSnapshotLineageLines(blob, [3, 1, 2, 2, 0, -1, 4, 1.5, Number.NaN])).toEqual(
      decodeSnapshotLineageRange(blob, 1, 3),
    );
    expect(decodeSnapshotLineageLines(blob, [])).toEqual([]);
    expect(() => decodeSnapshotLineageLines(new Uint8Array(17), [1])).toThrow(
      /not a multiple of 16/,
    );
  });

  it("binds a prepared lineage to its snapshot identity and rejects forged views", () => {
    const blob = seedBlob();
    const identity = { snapshotId: 7, snapshotHash: "epoch:abcd" };
    const lineage = prepareSnapshotLineage(blob, 3, identity);
    expect(lineage).not.toBeNull();
    if (lineage === null) return;
    expect(lineage.snapshotId).toBe(7);
    expect(lineage.snapshotHash).toBe("epoch:abcd");
    expect(lineage.lineCount).toBe(3);
    expect(validatedSnapshotLineageMatches(lineage, 7, "epoch:abcd")).toBe(true);
    expect(validatedSnapshotLineageMatches(lineage, 8, "epoch:abcd")).toBe(false);
    expect(validatedSnapshotLineageMatches(lineage, 7, "epoch:other")).toBe(false);
    expect(Object.isFrozen(lineage)).toBe(true);
    expect(() => {
      (lineage as { snapshotId: number }).snapshotId = 99;
    }).toThrow(TypeError);

    const exposed = lineage.bytes;
    exposed[0] = 0;
    expect(lineage.bytes[0]).toBe(blob[0]);
    blob[0] = 0;
    expect(lineage.bytes[0]).toBe(seedBlob()[0]);
    expect(decodeSnapshotLineageLinesIn(lineage, [1, 2]).map((row) => row.lineId)).toEqual([
      11, 22,
    ]);
    expect(snapshotLineageLineIdsPresentIn(lineage, new Set([11, 33]))).toEqual(new Set([11, 33]));

    const forged = {
      bytes: seedBlob(),
      lineCount: 3,
      snapshotId: 7,
      snapshotHash: "epoch:abcd",
    } as unknown as ValidatedSnapshotLineage;
    expect(validatedSnapshotLineageMatches(forged, 7, "epoch:abcd")).toBe(false);
    expect(snapshotLineageLineIdsPresentIn(forged, new Set([11]))).toEqual(new Set());
    expect(decodeSnapshotLineageLinesIn(forged, [1])).toEqual([]);
    const cloned = Object.freeze({ ...lineage }) as unknown as ValidatedSnapshotLineage;
    expect(validatedSnapshotLineageMatches(cloned, 7, "epoch:abcd")).toBe(false);
    expect(snapshotLineageLineIdsPresentIn(cloned, new Set([11]))).toEqual(new Set());
    expect(decodeSnapshotLineageLinesIn(cloned, [1])).toEqual([]);
    expect(prepareSnapshotLineage(blob, 3, { snapshotId: -1, snapshotHash: "x" })).toBeNull();
    expect(prepareSnapshotLineage(blob, 3, { snapshotId: 1, snapshotHash: "" })).toBeNull();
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

  it("retires absent ids across sessions while preserving every present id", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const seeded = seedSnapshot(store, "/validation/retire-sessions.ts");
      const sessionA = "session-retire-a";
      const sessionB = "session-retire-b";
      const rows = ANCHORS.map((hash, position) => ({ position, hash }));
      await createSessionHandle(sessionA, seeded.path, store).recordLeases(
        rows,
        snapshotHashFor(CONTENT),
      );
      const insertLease = store.db.prepare(
        "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
          "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      );
      insertLease.run(sessionB, seeded.path, "Zz11", 11, "0", snapshotHashFor(CONTENT), 1, 1);
      insertLease.run(sessionB, seeded.path, "Zz99", 99, "0", snapshotHashFor(CONTENT), 2, 1);

      retireAbsentLeases(store.db, seeded.path, seeded.snapshotId, 1_234);

      expect(
        loadLeases(store, sessionA, seeded.path).every((lease) => lease.retired_at === null),
      ).toBe(true);
      const other = loadLeases(store, sessionB, seeded.path);
      expect(other.find((lease) => lease.line_id === 11)?.retired_at).toBeNull();
      expect(other.find((lease) => lease.line_id === 99)?.retired_at).toBe(1_234);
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

  it("fails closed when retire receives a validated lineage bound to another snapshot", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const seeded = seedSnapshot(store, "/validation/retire-bound.ts");
      const sessionKey = "session-retire-bound";
      const rows = ANCHORS.map((hash, position) => ({ position, hash }));
      await createSessionHandle(sessionKey, seeded.path, store).recordLeases(
        rows,
        snapshotHashFor(CONTENT),
      );
      const other = prepareSnapshotLineage(seeded.blob, 3, {
        snapshotId: seeded.snapshotId + 1,
        snapshotHash: "epoch:other",
      });
      expect(other).not.toBeNull();
      retireAbsentLeases(store.db, seeded.path, seeded.snapshotId, 1_234, other);
      const leases = loadLeases(store, sessionKey, seeded.path);
      expect(leases).toHaveLength(3);
      expect(leases.every((lease) => lease.retired_at === 1_234)).toBe(true);
    });
  });
});

describe("checked snapshot lineage encode/bind (#452)", () => {
  const identity = { snapshotId: 42, snapshotHash: "epoch:checked" };

  it("encodes byte-identically to the unchecked encoder for valid anchors", () => {
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    const unchecked = encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    expect([...checked]).toEqual([...unchecked]);
    const noRaw = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], null);
    expect([...noRaw]).toEqual([
      ...encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], null),
    ]);
  });

  it("rejects invalid anchors during checked encode, not at bind time", () => {
    for (const bad of [["AB!1"], ["!!!!"], ["Ab1~"], ["Ab1é"], ["Ab1"]]) {
      expect(() => encodeCheckedSnapshotLineageColumns(bad, [11], [1], [4])).toThrow(/anchor/);
    }
    expect(() =>
      encodeCheckedSnapshotLineageColumns(["Ab12", "Cd34", "!!!!"], LINE_IDS, [1, 2, 3], [4, 5, 6]),
    ).toThrow(/production anchor spelling/);
  });

  it("binds checked bytes with zero copy and decodes through the validated view", () => {
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, null, 6]);
    const bound = bindCheckedSnapshotLineage(checked, 3, identity);
    expect(bound.snapshotId).toBe(42);
    expect(bound.snapshotHash).toBe("epoch:checked");
    expect(bound.lineCount).toBe(3);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(validatedSnapshotLineageMatches(bound, 42, "epoch:checked")).toBe(true);
    expect([...bound.bytes]).toEqual([...checked]);
    const decoded = decodeSnapshotLineageValidated(bound);
    expect(decoded.map((row) => row.anchor)).toEqual(ANCHORS);
    expect(decoded.map((row) => row.lineId)).toEqual(LINE_IDS);
    expect(decoded.map((row) => row.rawHash)).toEqual([4, null, 6]);
    const exposed = bound.bytes;
    exposed[0] = 99;
    expect(bound.bytes[0]).toBe(checked[0]);
    expect(decodeSnapshotLineageValidated(bound)[0]!.lineId).toBe(LINE_IDS[0]);
    expect(() => bindCheckedSnapshotLineage(checked, 3, identity)).toThrow(
      /bindCheckedSnapshotLineage requires/,
    );
  });

  it("rejects foreign and unchecked buffers fail-closed", () => {
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    const foreign = new Uint8Array(checked);
    expect([...foreign]).toEqual([...checked]);
    expect(() => bindCheckedSnapshotLineage(foreign, 3, identity)).toThrow(
      /encodeCheckedSnapshotLineageColumns/,
    );
    expect(() => bindCheckedSnapshotLineage(checked.slice(), 3, identity)).toThrow(
      /encodeCheckedSnapshotLineageColumns/,
    );
    const unchecked = encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    expect(() => bindCheckedSnapshotLineage(unchecked, 3, identity)).toThrow(
      /encodeCheckedSnapshotLineageColumns/,
    );
    expect(() => bindCheckedSnapshotLineage(new Uint8Array(48), 3, identity)).toThrow(
      /encodeCheckedSnapshotLineageColumns/,
    );
  });

  it("rejects a mismatched lineCount or invalid identity even for checked bytes", () => {
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    expect(() => bindCheckedSnapshotLineage(checked, 2, identity)).toThrow(/lineCount/);
    expect(() => bindCheckedSnapshotLineage(checked, 4, identity)).toThrow(/lineCount/);
    expect(() =>
      bindCheckedSnapshotLineage(checked, 3, { snapshotId: -1, snapshotHash: "epoch:x" }),
    ).toThrow(/snapshotId/);
    expect(() =>
      bindCheckedSnapshotLineage(checked, 3, { snapshotId: 1, snapshotHash: "" }),
    ).toThrow(/snapshotHash/);
  });

  it("encodes the persisted little-endian layout independent of host order", () => {
    const lineId = 0x01020304;
    const canonHash = 0xa0b0c0d0;
    const rawHash = 0x11223344;
    const anchor = "Ab12";
    const expected = new Uint8Array(16);
    const view = new DataView(expected.buffer);
    view.setUint32(0, lineId, true);
    view.setUint32(4, canonHash, true);
    view.setUint32(8, rawHash, true);
    for (let index = 0; index < 4; index++) {
      expected[12 + index] = anchor.charCodeAt(index);
    }
    expect([...encodeSnapshotLineageColumns([anchor], [lineId], [canonHash], [rawHash])]).toEqual([
      ...expected,
    ]);
    expect([
      ...encodeCheckedSnapshotLineageColumns([anchor], [lineId], [canonHash], [rawHash]),
    ]).toEqual([...expected]);
  });

  it("encodeAndBind binds without exposing a mutable buffer to the caller", () => {
    let persisted: number[] | undefined;
    const bound = encodeAndBindCheckedSnapshotLineageColumns(
      ANCHORS,
      LINE_IDS,
      [1, 2, 3],
      [4, null, 6],
      (bytes) => {
        persisted = [...bytes];
        return identity;
      },
    );
    expect(bound).not.toBeNull();
    expect(persisted).toEqual([
      ...encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, null, 6]),
    ]);
    expect(decodeSnapshotLineageValidated(bound!).map((row) => row.lineId)).toEqual(LINE_IDS);
    expect(decodeSnapshotLineageValidated(bound!).map((row) => row.rawHash)).toEqual([4, null, 6]);
    const exposed = bound!.bytes;
    exposed[0] = 99;
    expect(decodeSnapshotLineageValidated(bound!)[0]!.lineId).toBe(LINE_IDS[0]);
    expect(
      encodeAndBindCheckedSnapshotLineageColumns(
        ANCHORS,
        LINE_IDS,
        [1, 2, 3],
        [4, 5, 6],
        () => null,
      ),
    ).toBeNull();
  });

  it("encodeAndBind rejects when persist detaches the encoded bytes", () => {
    expect(() =>
      encodeAndBindCheckedSnapshotLineageColumns(
        ANCHORS,
        LINE_IDS,
        [1, 2, 3],
        [4, 5, 6],
        (bytes) => {
          (bytes.buffer as ArrayBuffer & { transfer?: () => ArrayBuffer }).transfer?.();
          return identity;
        },
      ),
    ).toThrow(/detached/);
  });

  it("rejects detached buffers, non-Uint8Array, null identity, and non-integer counts", () => {
    const detach = (source: Uint8Array): Uint8Array => {
      (source.buffer as ArrayBuffer & { transfer?: () => ArrayBuffer }).transfer?.();
      return source;
    };
    const empty = detach(encodeCheckedSnapshotLineageColumns([], [], [], []));
    expect(empty.byteLength).toBe(0);
    expect(() => bindCheckedSnapshotLineage(empty, 0, identity)).toThrow(/detached/);
    expect(prepareSnapshotLineage(detach(new Uint8Array(0)), 0, identity)).toBeNull();
    const checked = encodeCheckedSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    expect(() =>
      bindCheckedSnapshotLineage(new ArrayBuffer(48) as unknown as Uint8Array, 3, identity),
    ).toThrow(/bindCheckedSnapshotLineage requires/);
    expect(() =>
      bindCheckedSnapshotLineage(checked, 3, null as unknown as typeof identity),
    ).toThrow(/snapshot identity/);
    expect(() => bindCheckedSnapshotLineage(checked, 1.5, identity)).toThrow(/lineCount/);
    expect(() => bindCheckedSnapshotLineage(checked, Number.NaN, identity)).toThrow(/lineCount/);
    expect(() =>
      bindCheckedSnapshotLineage(checked, 3, { snapshotId: 2 ** 53, snapshotHash: "epoch:x" }),
    ).toThrow(/snapshotId/);
    expect(() =>
      bindCheckedSnapshotLineage(checked, 3, { snapshotId: 1.5, snapshotHash: "epoch:x" }),
    ).toThrow(/snapshotId/);
  });
});

describe("packed anchor words (#455 round-2)", () => {
  it("collects the validated lineage's anchor words; corrupt blobs fail closed", () => {
    const blob = encodeSnapshotLineageColumns(ANCHORS, LINE_IDS, [1, 2, 3], [4, 5, 6]);
    expect(snapshotLineageAnchorWords(blob)).toEqual(
      new Set(ANCHORS.map((anchor) => anchorWordOf(anchor))),
    );
    expect(anchorWordOf("ABC")).toBeNull();
    expect(snapshotLineageAnchorWords(new Uint8Array(4))).toBeNull();
    const forged = new Uint8Array(blob);
    forged[12] = 0x01;
    expect(snapshotLineageAnchorWords(forged)).toBeNull();
  });
});
