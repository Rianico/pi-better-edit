import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import * as utils from "../../src/utils.js";
import { loadHashStore, shutdownHashStore, type HashStore } from "../../src/hash-store";
import {
  adoptPinnedSnapshotFor,
  snapshotHashFor,
  snapshotIOFor,
  upsertSnapshot,
  upsertSnapshotsFor,
} from "../../src/snapshot-store";
import { canonDigestU32, rawDigestU32 } from "../../src/hashline/canon-epoch.js";
import { hashesFor } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { LineTable } from "../../src/hashline/line-table.js";
import { encodeSnapshotLineageColumns } from "../../src/snapshot-lineage.js";
import { getWritableTempRoot, setupReadTest, withTempFile } from "../support/fixtures";
import { snapshotLineageBlob } from "../support/lineage-fixture";

interface SplitCall {
  name: string;
  frames: string[];
}

vi.mock("../../src/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils.js")>();
  const __splitCalls: SplitCall[] = [];
  const record = (name: string): void => {
    __splitCalls.push({
      name,
      frames: (new Error("split").stack ?? "").split("\n").slice(1),
    });
  };
  return {
    ...actual,
    __splitCalls,
    splitLines: (text: string) => {
      record("splitLines");
      return actual.splitLines(text);
    },
    visLines: (text: string) => {
      record("visLines");
      return actual.visLines(text);
    },
  };
});

const splitCalls = (utils as unknown as { __splitCalls: SplitCall[] }).__splitCalls;

function splitLinesCalls(): SplitCall[] {
  return splitCalls.filter((call) => call.name === "splitLines");
}

function materializeSplitLinesCalls(): SplitCall[] {
  return splitLinesCalls().filter((call) =>
    call.frames.some((frame) => frame.includes("materializeSnapshotInTxn")),
  );
}

function splitReference(text: string): string[] {
  if (text.length === 0) return [""];
  const lines = text.split("\n");
  return text.endsWith("\n") ? lines.slice(0, -1) : lines;
}

function expectedLineage(
  content: string,
  hashes: readonly string[],
  lineIds: readonly number[],
): Uint8Array {
  const lines = splitReference(content);
  expect(lines).toHaveLength(hashes.length);
  const canon = Uint32Array.from(lines, (line) => canonDigestU32(line));
  const raw = Uint32Array.from(lines, (line) => rawDigestU32(line));
  return encodeSnapshotLineageColumns(hashes, Uint32Array.from(lineIds), canon, raw);
}

function lineageBlob(store: HashStore, path: string, snapshotHash: string): Buffer {
  const row = store.db
    .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ? AND snapshot_hash = ?")
    .get(path, snapshotHash) as { snapshot_id: number } | undefined;
  if (row === undefined) throw new Error(`missing snapshot row for ${path} (${snapshotHash})`);
  const blob = snapshotLineageBlob(store.db, row.snapshot_id);
  if (blob === null) throw new Error(`missing lineage for snapshot ${row.snapshot_id}`);
  return Buffer.from(blob);
}

function expectBlobEqual(actual: Buffer, expected: Uint8Array): void {
  expect(Buffer.compare(actual, Buffer.from(expected))).toBe(0);
}

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "pi-materialize-lines-"));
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

describe("snapshot materialization — adopt-existing skips line work", () => {
  it("upsertSnapshot, upsertSnapshotsFor and adoptPinnedSnapshotFor invoke splitLines zero times", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/adopt-existing.ts";
      const content = "alpha\nbravo\n";
      const hashes = ["AAAA", "BBBB"];
      const snapshotHash = snapshotHashFor(content);
      const descriptor = { path, snapshotHash, lineCount: 2, hashes, content };

      upsertSnapshot(store, descriptor);

      splitCalls.length = 0;
      upsertSnapshot(store, descriptor);
      expect(splitLinesCalls()).toHaveLength(0);

      await upsertSnapshotsFor([{ descriptor }]);
      expect(splitLinesCalls()).toHaveLength(0);

      await adoptPinnedSnapshotFor(descriptor);
      expect(splitLinesCalls()).toHaveLength(0);
    });
  });

  it("a warm read after a stat-identity miss invokes splitLines zero times", async () => {
    const content = `${Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    await withTempFile("warm-stat-miss.txt", content, async ({ cwd, path }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      await readTool.execute("r1", { file: "warm-stat-miss.txt" }, undefined, undefined, ctx);

      await writeFile(path, content, "utf8");
      const future = new Date(Date.now() + 10_000);
      await utimes(path, future, future);

      splitCalls.length = 0;
      const result = await readTool.execute(
        "r2",
        { file: "warm-stat-miss.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(result.content[0]?.text).toContain("│line 1");
      expect(splitLinesCalls()).toHaveLength(0);
    });
  });
});

describe("snapshot materialization — read paths", () => {
  it("cold and drifted reads call splitLines at most once inside materializeSnapshotInTxn", async () => {
    const content = `${Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    await withTempFile("cold-drift.txt", content, async ({ cwd, path }) => {
      const { readTool, ctx } = setupReadTest(cwd);

      splitCalls.length = 0;
      await readTool.execute("r1", { file: "cold-drift.txt" }, undefined, undefined, ctx);
      const coldMaterializeCalls = materializeSplitLinesCalls().length;

      const drifted = `inserted one\ninserted two\n${content}`;
      await writeFile(path, drifted, "utf8");
      await readTool.execute("r2", { file: "cold-drift.txt" }, undefined, undefined, ctx);
      const driftMaterializeCalls = materializeSplitLinesCalls().length - coldMaterializeCalls;

      expect(coldMaterializeCalls).toBeLessThanOrEqual(1);
      expect(driftMaterializeCalls).toBeLessThanOrEqual(1);
      expect(coldMaterializeCalls + driftMaterializeCalls).toBeLessThanOrEqual(1);
      expect(splitLinesCalls().length).toBeLessThanOrEqual(1);
    });
  });
});

describe("snapshot materialization — byte-identical lineage BLOBs", () => {
  it("adopt-existing leaves the stored lineage BLOB unchanged", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/adopt-blob.ts";
      const content = "alpha\nbravo\n";
      const hashes = ["AAAA", "BBBB"];
      const snapshotHash = snapshotHashFor(content);
      const descriptor = { path, snapshotHash, lineCount: 2, hashes, content };

      upsertSnapshot(store, descriptor);
      const before = lineageBlob(store, path, snapshotHash);

      splitCalls.length = 0;
      upsertSnapshot(store, descriptor);
      await upsertSnapshotsFor([{ descriptor }]);
      await adoptPinnedSnapshotFor(descriptor);

      const after = lineageBlob(store, path, snapshotHash);
      expect(Buffer.compare(after, before)).toBe(0);
      expect(splitLinesCalls()).toHaveLength(0);
    });
  });

  it("fresh inserts match the reference BLOB across walk, lines and lineTable routes", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const content = "alpha\nbravo\n";
      const hashes = ["AAAA", "BBBB"];
      const snapshotHash = snapshotHashFor(content);
      const lines = splitReference(content);
      const expected = expectedLineage(content, hashes, [1, 2]);

      const walkPath = "/fresh-walk.ts";
      splitCalls.length = 0;
      upsertSnapshot(store, { path: walkPath, snapshotHash, lineCount: 2, hashes, content });
      expect(splitLinesCalls()).toHaveLength(0);
      expectBlobEqual(lineageBlob(store, walkPath, snapshotHash), expected);

      const linesPath = "/fresh-lines.ts";
      splitCalls.length = 0;
      upsertSnapshot(store, {
        path: linesPath,
        snapshotHash,
        lineCount: 2,
        hashes,
        content,
        lines,
      });
      expect(splitLinesCalls()).toHaveLength(0);
      expectBlobEqual(lineageBlob(store, linesPath, snapshotHash), expected);

      const tablePath = "/fresh-table.ts";
      const table = LineTable.fromLines({ content, lines, anchors: hashes });
      splitCalls.length = 0;
      upsertSnapshot(store, {
        path: tablePath,
        snapshotHash,
        lineCount: 2,
        hashes,
        content,
        lineTable: table,
      });
      expect(splitLinesCalls()).toHaveLength(0);
      expectBlobEqual(lineageBlob(store, tablePath, snapshotHash), expected);
    });
  });

  it("fresh insertion with drift alignment keeps the lineage BLOB byte-identical", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      const path = "/drift-align.ts";
      const base = "alpha\nbravo\ncharlie\n";
      upsertSnapshot(store, {
        path,
        snapshotHash: snapshotHashFor(base),
        lineCount: 3,
        hashes: ["AAAA", "BBBB", "CCCC"],
        content: base,
      });

      const drifted = "insert one\ninsert two\nalpha\nbravo\ncharlie\n";
      const driftLines = splitReference(drifted);
      splitCalls.length = 0;
      const hashes = await hashesFor(drifted, {
        path,
        persist: true,
        snapshotIO: snapshotIOFor(store),
        retireLeases: true,
        lines: driftLines,
      });
      expect(splitLinesCalls()).toHaveLength(0);

      const blob = lineageBlob(store, path, snapshotHashFor(drifted));
      expectBlobEqual(blob, expectedLineage(drifted, hashes, [4, 5, 1, 2, 3]));
    });
  });
});
