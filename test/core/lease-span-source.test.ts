import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { leaseSpanSource } from "../../src/mutation-engine/edit-source.js";
import { TurnFileState } from "../../src/mutation-engine/turn-state.js";
import { createSessionHandle } from "../../src/served-session/session.js";
import * as sessionModule from "../../src/served-session/session.js";
import { setupIntegrationTest, withTempFile } from "../support/fixtures.js";

const CONTENT = "alpha\nbravo\ncharlie\n";
const FILE = "lease-source.txt";

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface ServedFixture {
  store: Awaited<ReturnType<typeof loadHashStore>>;
  sessionKey: string;
  absolutePath: string;
  anchors: string[];
  served: (string | null)[];
  canonDigests: (string | null)[];
}

let sessionSeq = 0;

async function seedServedFile(run: (fixture: ServedFixture) => void): Promise<void> {
  const sessionKey = `lease-span-source-${++sessionSeq}`;
  await withTempFile(FILE, CONTENT, async ({ cwd }) => {
    const { ctx, readTool } = setupIntegrationTest(cwd);
    const scopedCtx = { ...ctx, sessionManager: { getSessionId: () => sessionKey } };
    await readTool.execute("r1", { file: FILE }, undefined, undefined, scopedCtx);
    const store = await loadHashStore();
    const row = store.db
      .prepare("SELECT file_path FROM served_leases WHERE session_id = ? LIMIT 1")
      .get(sessionKey) as { file_path: string } | undefined;
    expect(row).toBeDefined();
    const absolutePath = row!.file_path;
    const handle = createSessionHandle(sessionKey, absolutePath, store);
    const served = await handle.load();
    const canonDigests = await handle.loadCanonDigests();
    const anchors = served.filter((hash): hash is string => hash !== null);
    expect(anchors).toHaveLength(3);
    run({ store, sessionKey, absolutePath, anchors, served, canonDigests });
  });
}

function plantHome(
  fixture: ServedFixture,
  home: string,
  lease: {
    anchor: string;
    line_id: number;
    canon_hash: string;
    served_snapshot_hash: string;
    served_line_number: number;
  },
): void {
  fixture.store.db
    .prepare(
      "INSERT INTO served_leases (session_id, file_path, anchor, line_id, canon_hash, " +
        "served_snapshot_hash, served_line_number, updated_at, retired_at) " +
        "VALUES (?,?,?,?,?,?,?,?,NULL)",
    )
    .run(
      fixture.sessionKey,
      home,
      lease.anchor,
      lease.line_id,
      lease.canon_hash,
      lease.served_snapshot_hash,
      lease.served_line_number,
      Date.now(),
    );
}

describe("shared lease span source", () => {
  it("gives TurnFileState and leaseSpanSource identical leases, positions, hashes and homes", async () => {
    await seedServedFile((fixture) => {
      const base = fixture.store.db
        .prepare(
          "SELECT anchor, line_id, canon_hash, served_snapshot_hash, served_line_number " +
            "FROM served_leases WHERE session_id = ? AND file_path = ? ORDER BY served_line_number LIMIT 1",
        )
        .get(fixture.sessionKey, fixture.absolutePath) as {
        anchor: string;
        line_id: number;
        canon_hash: string;
        served_snapshot_hash: string;
        served_line_number: number;
      };
      plantHome(fixture, "/other/z.ts", base);
      plantHome(fixture, "/other/a.ts", base);
      plantHome(fixture, "/other/m.ts", base);

      const bulkSpy = vi.spyOn(sessionModule, "loadAnchorHomesForSession");
      const turn = new TurnFileState({
        store: fixture.store,
        sessionKey: fixture.sessionKey,
        absolutePath: fixture.absolutePath,
        content: CONTENT,
        anchors: fixture.anchors,
        served: fixture.served,
        canonDigests: fixture.canonDigests,
      });
      const standalone = leaseSpanSource({
        store: fixture.store,
        sessionKey: fixture.sessionKey,
        absolutePath: fixture.absolutePath,
        content: CONTENT,
      });
      expect(bulkSpy).not.toHaveBeenCalled();

      const turnSource = turn.leaseSpanSource();
      expect(turnSource.currentSnapshotHash).toBe(standalone.currentSnapshotHash);
      for (const anchor of [...fixture.anchors, "ZZZZ"]) {
        expect(turnSource.leaseFor(anchor)).toEqual(standalone.leaseFor(anchor));
      }
      const lineIds = turn.lineTable.lineIds.filter((id): id is number => id !== null);
      expect(lineIds).toHaveLength(3);
      for (const lineId of [...lineIds, 999]) {
        expect(turnSource.rebasedLineOf(lineId)).toBe(standalone.rebasedLineOf(lineId));
      }
      expect(turnSource.outlineFolds).toEqual(standalone.outlineFolds);

      const expectedHomes = ["/other/a.ts", "/other/m.ts", "/other/z.ts"];
      expect(turnSource.anchorHomes?.(fixture.anchors[0]!)).toEqual(expectedHomes);
      expect(turnSource.anchorHomes?.(fixture.anchors[0]!)).toEqual(expectedHomes);
      expect(turnSource.anchorHomes?.(fixture.anchors[1]!)).toEqual([]);
      expect(bulkSpy).toHaveBeenCalledTimes(1);

      expect(standalone.anchorHomes?.(fixture.anchors[0]!)).toEqual(expectedHomes);
      expect(standalone.anchorHomes?.(fixture.anchors[0]!)).toEqual(expectedHomes);
      expect(standalone.anchorHomes?.("ZZZZ")).toEqual([]);
      expect(bulkSpy).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps the bulk session lookup ordered like the per-anchor lookup", async () => {
    await seedServedFile((fixture) => {
      const base = fixture.store.db
        .prepare(
          "SELECT anchor, line_id, canon_hash, served_snapshot_hash, served_line_number " +
            "FROM served_leases WHERE session_id = ? AND file_path = ? ORDER BY served_line_number LIMIT 1",
        )
        .get(fixture.sessionKey, fixture.absolutePath) as {
        anchor: string;
        line_id: number;
        canon_hash: string;
        served_snapshot_hash: string;
        served_line_number: number;
      };
      plantHome(fixture, "/other/b.ts", base);
      plantHome(fixture, "/other/a.ts", base);

      const bulk = sessionModule.loadAnchorHomesForSession(fixture.store, fixture.sessionKey);
      for (const anchor of [base.anchor, fixture.anchors[1]!, "ZZZZ"]) {
        expect(bulk.get(anchor) ?? []).toEqual(
          sessionModule.loadAnchorHomes(fixture.store, fixture.sessionKey, anchor),
        );
      }
      const homes = bulk.get(base.anchor)!;
      expect(homes).toContain(fixture.absolutePath);
      expect(homes.filter((home) => home.startsWith("/other/"))).toEqual([
        "/other/a.ts",
        "/other/b.ts",
      ]);
    });
  });

  it("advances rebased positions and currentSnapshotHash with the working table", async () => {
    await seedServedFile((fixture) => {
      const turn = new TurnFileState({
        store: fixture.store,
        sessionKey: fixture.sessionKey,
        absolutePath: fixture.absolutePath,
        content: CONTENT,
        anchors: fixture.anchors,
        served: fixture.served,
        canonDigests: fixture.canonDigests,
      });
      const source = turn.leaseSpanSource();
      const leasedId = turn.lineTable.lineIds[1]!;
      expect(typeof leasedId).toBe("number");
      expect(source.rebasedLineOf(leasedId)).toBe(2);
      const initialHash = source.currentSnapshotHash;

      const insertSpans = [{ startLine: 1, endLine: 0, lines: ["inserted"] }];
      const insertedContent = `inserted\n${CONTENT}`;
      const insertedTable = turn.lineTable.splice({
        content: insertedContent,
        spans: insertSpans,
        pathSeed: turn.pathSeed(),
      });
      turn.advance(insertedTable, insertSpans);
      expect(turn.leaseSpanSource().rebasedLineOf(leasedId)).toBe(3);
      expect(turn.leaseSpanSource().currentSnapshotHash).toBe(insertedTable.snapshotHash());
      expect(turn.leaseSpanSource().currentSnapshotHash).not.toBe(initialHash);

      const deleteSpans = [{ startLine: 1, endLine: 1, lines: [] }];
      const restoredTable = turn.lineTable.splice({
        content: CONTENT,
        spans: deleteSpans,
        pathSeed: turn.pathSeed(),
      });
      turn.advance(restoredTable, deleteSpans);
      expect(turn.leaseSpanSource().rebasedLineOf(leasedId)).toBe(2);
      expect(turn.leaseSpanSource().currentSnapshotHash).toBe(initialHash);
    });
  });
});
