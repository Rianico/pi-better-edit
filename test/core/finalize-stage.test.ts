import { readFile, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadHashStore, type HashStore } from "../../src/hash-store.js";
import { ALPHA } from "../../src/hashline/alphabet.js";
import { LineTable } from "../../src/hashline/line-table.js";
import {
  canonicalAnchorPath,
  fileBaseIndex,
  lineHashes,
} from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { xxh32 } from "../../src/hashline/hasher.js";
import type { MutateLoopState } from "../../src/mutation-engine/mutate-loop.js";
import type { FinalizeInput } from "../../src/mutation-engine/finalize.js";
import { TurnFileState } from "../../src/mutation-engine/turn-state.js";
import { snapshotHashFor, upsertSnapshotFor } from "../../src/snapshot-store";
import {
  clearDiagnostics,
  getText,
  readDiagnostics,
  setupIntegrationTest,
  TEST_SESSION_ID,
  withTempDir,
} from "../support/fixtures.js";
function anchorAt(index: number): string {
  const base = ALPHA.length;
  let rest = index;
  const chars: string[] = [];
  for (let position = 0; position < 4; position++) {
    chars.push(ALPHA[rest % base]!);
    rest = Math.floor(rest / base);
  }
  return chars.reverse().join("");
}

beforeAll(async () => {
  await initHasher();
});

const { scanDrift } = await import("../../src/drift.js");
const { finalizeMutation } = await import("../../src/mutation-engine/finalize.js");

vi.mock("../../src/drift.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/drift.js")>();
  return { ...actual, scanDrift: vi.fn(async () => undefined) };
});

const RESULT = "alpha\nbeta\n";

function loopState(overrides: Partial<MutateLoopState> = {}): MutateLoopState {
  return {
    content: RESULT,
    hashes: ["mm11", "mm22"],
    lineIds: [null, null],
    warnings: [],
    appliedCount: 0,
    appliedIndices: new Set<number>(),
    noopCount: 0,
    totalAddedLines: 0,
    totalRemovedLines: 0,
    literalDeclarations: 0,
    union: { startLine: Infinity, endLine: -Infinity, startHash: "", endHash: "" },
    editedIntervals: [],
    lastApplied: undefined,
    blockedHashes: new Set<string>(),
    removedHashes: new Set<string>(),
    ...overrides,
  };
}

interface FinalizeOverrides {
  isPreview?: boolean;
  originalNormalized?: string;
  originalLines?: readonly string[];
  originalHashes?: string[];
  served?: (string | null)[];
  endingCounts?: FinalizeInput["endingCounts"];
}

function finalizeInput(
  state: MutateLoopState,
  store: HashStore,
  cwd: string,
  overrides: FinalizeOverrides = {},
): FinalizeInput {
  const turn = new TurnFileState({
    store,
    sessionKey: TEST_SESSION_ID,
    absolutePath: join(cwd, "sample.ts"),
    content: overrides.originalNormalized ?? RESULT,
    ...(overrides.originalLines !== undefined ? { lines: overrides.originalLines } : {}),
    anchors: overrides.originalHashes ?? ["oo11", "oo22"],
    served: overrides.served ?? [null, null],
    canonDigests: [],
    isPreview: overrides.isPreview ?? false,
  });
  return {
    state,
    path: "sample.ts",
    turn,
    bom: "",
    originalEnding: "\n",
    effectiveEnding: { value: "\n", source: "file" },
    endingCounts: overrides.endingCounts ?? { crlf: 0, lf: 2, cr: 0 },
    foreignCuts: [],
    spanMode: "hint",
  };
}

const EDITED_RANGE = { startLine: 1, endLine: 1, startHash: "mm11", endHash: "mm11", delta: 0 };

describe("finalize stage (CAND-15)", () => {
  it("adopts the committed snapshot's hashes when its line count matches the result", async () => {
    await withTempDir("finalize-adopt-", async (cwd) => {
      const store = await loadHashStore();
      const absolutePath = join(cwd, "sample.ts");
      const committedAnchors = ["zz11", "zz22"];
      await upsertSnapshotFor({
        path: absolutePath,
        snapshotHash: snapshotHashFor(RESULT),
        lineCount: 2,
        hashes: committedAnchors,
        content: RESULT,
        lineIds: [41, 42],
      });

      const state = loopState({
        hashes: ["mm11", "mm22"],
        lineIds: [null, null],
        appliedCount: 1,
        lastApplied: {
          content: RESULT,
          hashes: ["mm11", "mm22"],
          removedHashes: new Set(),
          resultHashes: ["mm11", "mm22"],
        },
      });

      const plan = await finalizeMutation(finalizeInput(state, store, cwd));

      expect(plan.resultHashes).toEqual(committedAnchors);
      expect(plan.resultLineIds).toEqual([41, 42]);
    });
  });

  it("reuses the working-buffer anchors for an applied edit instead of re-deriving them", async () => {
    await withTempDir("finalize-reuse-", async (cwd) => {
      const store = await loadHashStore();
      const workingHashes = ["mm11", "mm22"];
      const state = loopState({
        hashes: workingHashes,
        appliedCount: 1,
        lastApplied: {
          content: RESULT,
          hashes: workingHashes,
          removedHashes: new Set(),
          resultHashes: workingHashes,
        },
      });

      const plan = await finalizeMutation(finalizeInput(state, store, cwd));

      expect(plan.resultHashes).toBe(workingHashes);
    });
  });
  it("returns the finalize-authoritative anchors when the last edit's removals change blocked-hash allocation", async () => {
    await withTempDir("finalize-collision-", async (cwd) => {
      const store = await loadHashStore();
      const absolutePath = join(cwd, "sample.ts");
      const pathSeed = xxh32(canonicalAnchorPath(absolutePath));
      let freshLine = "fresh";
      let freshIndex = fileBaseIndex(freshLine, pathSeed);
      for (let attempt = 0; attempt < 200 && freshIndex < 1_000_000; attempt++) {
        freshLine = `fresh-${attempt}`;
        freshIndex = fileBaseIndex(freshLine, pathSeed);
      }
      expect(freshIndex).toBeGreaterThanOrEqual(1_000_000);

      const previous = "a\nb\nc\n";
      const result = `a\n${freshLine}\nc\n`;
      const previousHashes = [anchorAt(10), anchorAt(freshIndex), anchorAt(20)];
      const removed = new Set([previousHashes[1]!]);
      const workingHashes = await lineHashes(
        result,
        absolutePath,
        { content: previous, hashes: previousHashes, removedHashes: removed },
        undefined,
        false,
      );
      const authoritativeHashes = await lineHashes(
        result,
        absolutePath,
        { content: previous, hashes: previousHashes, removedHashes: removed },
        undefined,
        false,
        removed,
      );
      expect(authoritativeHashes).not.toEqual(workingHashes);

      const state = loopState({
        content: result,
        hashes: workingHashes,
        lineIds: [null, null, null],
        appliedCount: 1,
        lastApplied: {
          content: previous,
          hashes: previousHashes,
          removedHashes: removed,
          resultHashes: authoritativeHashes,
        },
        blockedHashes: removed,
        removedHashes: removed,
      });

      const plan = await finalizeMutation(
        finalizeInput(state, store, cwd, {
          originalNormalized: previous,
          originalHashes: previousHashes,
          endingCounts: { crlf: 0, lf: 3, cr: 0 },
          served: [null, null, null],
        }),
      );

      expect(plan.resultHashes).toBe(authoritativeHashes);
    });
  });
  it("commits the collision-adjusted anchor through the registered edit tool", async () => {
    await withTempDir("finalize-collision-e2e-", async (cwd) => {
      const previous = "a\nb\nc\n";
      const filePath = join(cwd, "sample.ts");
      await writeFile(filePath, previous, "utf-8");
      const absolutePath = await realpath(filePath);
      const pathSeed = xxh32(canonicalAnchorPath(absolutePath));
      let freshLine = "fresh";
      let freshIndex = fileBaseIndex(freshLine, pathSeed);
      for (let attempt = 0; attempt < 200 && freshIndex < 1_000_000; attempt++) {
        freshLine = `fresh-${attempt}`;
        freshIndex = fileBaseIndex(freshLine, pathSeed);
      }
      expect(freshIndex).toBeGreaterThanOrEqual(1_000_000);

      const previousHashes = [anchorAt(10), anchorAt(freshIndex), anchorAt(20)];
      const removed = new Set([previousHashes[1]!]);
      await upsertSnapshotFor({
        path: absolutePath,
        snapshotHash: snapshotHashFor(previous),
        lineCount: 3,
        hashes: previousHashes,
        content: previous,
      });
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const read = await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      expect(getText(read)).toContain(`${previousHashes[1]}│b`);

      const editResult = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: previousHashes[1]!,
              anchor_to: previousHashes[1]!,
              text: freshLine,
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      const result = `a\n${freshLine}\nc\n`;
      const expected = await lineHashes(
        result,
        absolutePath,
        { content: previous, hashes: previousHashes, removedHashes: removed },
        undefined,
        false,
        removed,
      );
      const readBack = await readTool.execute(
        "r2",
        { file: "sample.ts" },
        undefined,
        undefined,
        ctx,
      );
      const freshRow = getText(readBack)
        .split("\n")
        .find((line) => line.includes(`│${freshLine}`));
      const working = await lineHashes(
        result,
        absolutePath,
        { content: previous, hashes: previousHashes, removedHashes: removed },
        undefined,
        false,
      );
      expect(expected).not.toEqual(working);
      expect(getText(editResult)).toContain("Successfully edited");
      expect(await readFile(filePath, "utf-8")).toBe(result);
      expect(freshRow?.slice(0, 4)).toBe(expected[1]);
    });
  });

  it("adopts the committed snapshot in preview while returning no persisted line ids", async () => {
    await withTempDir("finalize-preview-adopt-", async (cwd) => {
      const store = await loadHashStore();
      const absolutePath = join(cwd, "sample.ts");
      const committedAnchors = ["zz11", "zz22"];
      await upsertSnapshotFor({
        path: absolutePath,
        snapshotHash: snapshotHashFor(RESULT),
        lineCount: 2,
        hashes: committedAnchors,
        content: RESULT,
        lineIds: [41, 42],
      });
      const state = loopState({
        hashes: ["mm11", "mm22"],
        lineIds: [7, 8],
        appliedCount: 1,
        lastApplied: {
          content: RESULT,
          hashes: ["mm11", "mm22"],
          removedHashes: new Set(),
          resultHashes: ["mm11", "mm22"],
        },
      });

      const plan = await finalizeMutation(finalizeInput(state, store, cwd, { isPreview: true }));

      expect(plan.resultHashes).toEqual(committedAnchors);
      expect(plan.resultLineIds).toEqual([null, null]);
    });
  });

  it("keeps duplicate-line anchors and the removed anchor frozen in an applied working buffer", async () => {
    await withTempDir("finalize-dup-removed-", async (cwd) => {
      const store = await loadHashStore();
      const previous = "dup\nkeep\ndup\n";
      const previousHashes = ["aaaa", "bbbb", "cccc"];
      const removed = new Set(["aaaa"]);
      const workingHashes = ["bbbb", "cccc"];
      const state = loopState({
        content: "keep\ndup\n",
        hashes: workingHashes,
        lineIds: [null, null],
        appliedCount: 1,
        lastApplied: {
          content: previous,
          hashes: previousHashes,
          removedHashes: removed,
          resultHashes: workingHashes,
        },
        blockedHashes: new Set(["aaaa", "dddd"]),
        removedHashes: removed,
      });

      const plan = await finalizeMutation(
        finalizeInput(state, store, cwd, {
          originalNormalized: previous,
          originalHashes: previousHashes,
          endingCounts: { crlf: 0, lf: 3, cr: 0 },
          served: [null, null, null],
        }),
      );

      expect(plan.resultHashes).toBe(workingHashes);
      expect(plan.resultHashes).toEqual(["bbbb", "cccc"]);
      expect(plan.resultHashes).not.toContain("aaaa");
      expect(plan.removedHashes).toEqual(removed);
    });
  });

  it("leaves a no-op turn's anchors and line ids alone even when a committed snapshot exists", async () => {
    await withTempDir("finalize-noop-", async (cwd) => {
      const store = await loadHashStore();
      const absolutePath = join(cwd, "sample.ts");
      await upsertSnapshotFor({
        path: absolutePath,
        snapshotHash: snapshotHashFor(RESULT),
        lineCount: 2,
        hashes: ["zz11", "zz22"],
        content: RESULT,
        lineIds: [41, 42],
      });
      const workingHashes = ["mm11", "mm22"];
      const state = loopState({
        hashes: workingHashes,
        lineIds: [7, 8],
        appliedCount: 0,
        noopCount: 1,
      });

      const plan = await finalizeMutation(finalizeInput(state, store, cwd));

      expect(plan.resultHashes).toBe(workingHashes);
      expect(plan.resultLineIds).toEqual([7, 8]);
      expect(plan.noopCount).toBe(1);
    });
  });

  it("passes a lazy canon-digest provider to the drift scan and shares a computed cache with the result table", async () => {
    await withTempDir("finalize-lazy-canon-", async (cwd) => {
      const store = await loadHashStore();
      vi.mocked(scanDrift).mockClear();
      const table = LineTable.fromContent(RESULT, ["mm11", "mm22"], [null, null]);
      const canonSpy = vi.spyOn(table, "canonHashes");
      const state = loopState({
        hashes: ["mm11", "mm22"],
        lineIds: [null, null],
        appliedCount: 1,
        lastApplied: {
          content: RESULT,
          hashes: ["mm11", "mm22"],
          removedHashes: new Set(),
          resultHashes: ["mm11", "mm22"],
        },
        lineTable: table,
        union: { startLine: 1, endLine: 1, startHash: "mm11", endHash: "mm11" },
        editedIntervals: [EDITED_RANGE],
      });

      await finalizeMutation(finalizeInput(state, store, cwd));
      const firstInput = vi.mocked(scanDrift).mock.calls.at(-1)?.[0];
      expect(typeof firstInput?.resultCanonHashes).toBe("function");
      expect(canonSpy).not.toHaveBeenCalled();

      let produced: Uint32Array | undefined;
      const secondTable = LineTable.fromContent(RESULT, ["mm11", "mm22"], [null, null]);
      const secondSpy = vi.spyOn(secondTable, "canonHashes");
      vi.mocked(scanDrift).mockImplementationOnce(async (input) => {
        const source = input.resultCanonHashes;
        if (typeof source === "function") produced = source();
        return undefined;
      });
      const plan = await finalizeMutation(
        finalizeInput(
          loopState({
            hashes: ["mm11", "mm22"],
            lineIds: [null, null],
            appliedCount: 1,
            lastApplied: {
              content: RESULT,
              hashes: ["mm11", "mm22"],
              removedHashes: new Set(),
              resultHashes: ["mm11", "mm22"],
            },
            lineTable: secondTable,
            union: { startLine: 1, endLine: 1, startHash: "mm11", endHash: "mm11" },
            editedIntervals: [EDITED_RANGE],
          }),
          store,
          cwd,
        ),
      );
      expect(secondSpy).toHaveBeenCalledTimes(1);
      expect(plan.resultLineTable?.canonHashes()).toEqual(produced);
      expect(secondSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("returns no drift notice and records a diagnostic when the drift scan throws", async () => {
    await withTempDir("finalize-drift-throw-", async (cwd) => {
      const store = await loadHashStore();
      clearDiagnostics();
      vi.mocked(scanDrift).mockRejectedValueOnce(new Error("drift scan exploded"));
      const state = loopState({
        union: { startLine: 1, endLine: 1, startHash: "mm11", endHash: "mm11" },
        editedIntervals: [EDITED_RANGE],
      });

      const plan = await finalizeMutation(finalizeInput(state, store, cwd));

      expect(plan.driftNotice).toBeUndefined();
      expect(
        readDiagnostics().some((record) =>
          record.message.includes("Failed to compute drift notice:"),
        ),
      ).toBe(true);
    });
  });

  it("skips the drift scan in preview and when no interval was edited", async () => {
    await withTempDir("finalize-drift-skip-", async (cwd) => {
      const store = await loadHashStore();
      vi.mocked(scanDrift).mockClear();

      const previewState = loopState({
        hashes: ["zz11"],
        appliedCount: 0,
        union: { startLine: 1, endLine: 1, startHash: "mm11", endHash: "mm11" },
        editedIntervals: [EDITED_RANGE],
        lastApplied: {
          content: RESULT,
          hashes: ["mm11", "mm22"],
          removedHashes: new Set(),
          resultHashes: ["mm11", "mm22"],
        },
      });
      const previewPlan = await finalizeMutation(
        finalizeInput(previewState, store, cwd, { isPreview: true }),
      );
      expect(scanDrift).not.toHaveBeenCalled();
      expect(previewPlan.appliedCount).toBe(0);
      expect(previewPlan.resultHashes).toEqual(["zz11"]);
      expect(previewPlan.resultLineIds).toEqual([null, null]);

      const liveState = loopState({
        union: { startLine: Infinity, endLine: -Infinity, startHash: "", endHash: "" },
        editedIntervals: [EDITED_RANGE],
      });
      await finalizeMutation(finalizeInput(liveState, store, cwd));
      expect(scanDrift).not.toHaveBeenCalled();
    });
  });
});
