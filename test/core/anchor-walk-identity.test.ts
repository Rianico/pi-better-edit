/**
 * The walk's anchors are the served contract: the identity plan is seeded from the file's own absolute
 * path, so derivation is a pure function of (path, content) and the recorded anchors below are stable
 * across runs and stores. A served page must therefore hand out exactly the anchors the whole-content
 * call produces — never the content-only spelling, which the file-scoped edit pipeline would refuse as
 * foreign.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { walkLines } from "../../src/file-content/line-walker.js";
import { loadHashStore } from "../../src/hash-store.js";
import {
  _lineHashesPure,
  canonDigestU32,
  defaultHashIdentity,
  fileHashesFor,
  rawDigestU32,
} from "../../src/hashline/hash-identity.js";
import { snapshotIOFor } from "../../src/snapshot-store";
import { splitLines } from "../../src/utils.js";
import {
  getText,
  setupReadTest,
  useTestHome,
  withTempDir,
  withTempFile,
} from "../support/fixtures";

useTestHome();

beforeAll(() => {
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
});

const RECORDED = ["KHW1", "YD16", "vlIB", "DYgm", "jEaJ"] as const;
/**
 * Nine distinct canons over 4000 lines: identical canons land on one slot, so an array this long and
 * this distinct can only come out of probing for the next free slot 3991 times.
 */
const COLLIDING = `${Array.from({ length: 4000 }, (_, index) => `line ${index % 9}`).join("\n")}\n`;
const PATH = "/anchor-identity.ts";

function walkAssigned(content: string, assign: (line: string) => string): string[] {
  const assigned: string[] = [];
  walkLines(content, [], (line) => void assigned.push(assign(line)));
  return assigned;
}

describe("the anchors a served read hands out", () => {
  it("are the ones recorded before this walk existed", async () => {
    const source = "a\nb\nc\nd\ne\n";
    const plan = await defaultHashIdentity.anchorsForWalk(source, { path: PATH, persist: false });
    expect(plan.cached).toBeUndefined();
    expect(plan.cached ?? walkAssigned(source, plan.assign!)).toEqual([...RECORDED]);
    expect(fileHashesFor(PATH, source)).toEqual([...RECORDED]);
  });
});

describe("the walk assigns the anchors the whole-content assignment produces", () => {
  it("agrees line for line, in order and in length, on a file that collides", async () => {
    const oracle = fileHashesFor(PATH, COLLIDING);
    expect(new Set(splitLines(COLLIDING)).size).toBe(9);
    expect(new Set(oracle).size).toBe(oracle.length);
    const plan = await defaultHashIdentity.anchorsForWalk(COLLIDING, {
      path: PATH,
      persist: false,
    });
    expect(plan.assign).toBeDefined();
    const assigned = walkAssigned(COLLIDING, plan.assign!);
    expect(assigned).toEqual(oracle);
    expect(assigned).toHaveLength(oracle.length);
  });

  it("agrees when the caller blocks hashes as already used", async () => {
    const blocked = new Set(_lineHashesPure("line 3\nline 4\n"));
    const plan = await defaultHashIdentity.anchorsForWalk(COLLIDING, {
      path: PATH,
      persist: false,
      blockedHashes: blocked,
    });
    expect(walkAssigned(COLLIDING, plan.assign!)).toEqual(fileHashesFor(PATH, COLLIDING, blocked));
  });

  it("hands over the store's anchors and no assignment when the snapshot is already held", async () => {
    await withTempDir("anchor-identity-", async () => {
      const store = await loadHashStore();
      const snapshotIO = snapshotIOFor(store);
      const eager = await defaultHashIdentity.hashesFor(COLLIDING, { path: PATH, snapshotIO });
      const plan = await defaultHashIdentity.anchorsForWalk(COLLIDING, {
        path: PATH,
        persist: false,
        snapshotIO,
      });
      expect(plan.cached).toEqual(eager);
      expect(plan.assign).toBeUndefined();
    });
  });

  it("serves a page whose anchors are the whole-content assignment's, row for row", async () => {
    await withTempFile("collide.ts", COLLIDING, async ({ cwd, path }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const result = await readTool.execute(
        "r1",
        { file: "collide.ts", windows: [{ offset: 2, limit: 12 }] },
        undefined,
        undefined,
        ctx,
      );
      const rows = getText(result)
        .split("\n")
        .filter((row) => /^[A-Za-z0-9]{4}│/.test(row));
      expect(rows).toHaveLength(12);
      expect(rows.map((row) => row.slice(0, 4))).toEqual(
        fileHashesFor(path, COLLIDING).slice(1, 13),
      );
    });
  });
});

describe("the walk carries aligned line identities for snapshot materialization (#408)", () => {
  const LINEAGE = [
    {
      lineNumber: 1,
      lineId: 77,
      anchor: "AAAA",
      canonHash: canonDigestU32("alpha"),
      rawHash: rawDigestU32("alpha"),
    },
  ];

  function lineageIO(upsert?: (...args: unknown[]) => Promise<void>) {
    return {
      get: async () => undefined,
      latestLineage: async () => LINEAGE,
      upsert: upsert ?? (async () => undefined),
    };
  }

  it("exposes the inherited ids the alignment paired, null for unpaired fresh lines", async () => {
    const plan = await defaultHashIdentity.anchorsForWalk("head\nalpha\n", {
      path: "/lane-i408/walk-lineids.ts",
      persist: false,
      snapshotIO: lineageIO(),
    });
    expect(plan.cached).toHaveLength(2);
    expect(plan.lineIds).toEqual([null, 77]);
  });

  it("passes the alignment-derived ids to the snapshot upsert for the same content", async () => {
    const captured: unknown[] = [];
    const io = lineageIO(async (...args: unknown[]) => {
      captured.push(args[6]);
    });
    await defaultHashIdentity.hashesFor("head\nalpha\n", {
      path: "/lane-i408/upsert-lineids.ts",
      snapshotIO: io,
    });
    expect(captured).toEqual([[null, 77]]);
  });
});
