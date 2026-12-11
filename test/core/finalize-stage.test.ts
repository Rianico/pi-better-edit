import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadHashStore } from "../../src/hash-store.js";
import type { MutateLoopState } from "../../src/mutation-engine/mutate-loop.js";
import type { FinalizeInput } from "../../src/mutation-engine/finalize.js";
import { snapshotHashFor, upsertSnapshotFor } from "../../src/snapshot-store";
import {
  clearDiagnostics,
  readDiagnostics,
  TEST_SESSION_ID,
  withTempDir,
} from "../support/fixtures.js";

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

function finalizeInput(
  state: MutateLoopState,
  store: FinalizeInput["store"],
  cwd: string,
  overrides: Partial<FinalizeInput> = {},
): FinalizeInput {
  return {
    state,
    path: "sample.ts",
    absolutePath: join(cwd, "sample.ts"),
    originalNormalized: RESULT,
    originalHashes: ["oo11", "oo22"],
    bom: "",
    originalEnding: "\n",
    effectiveEnding: { value: "\n", source: "file" },
    endingCounts: { crlf: 0, lf: 2, cr: 0 },
    served: [null, null],
    isPreview: false,
    sessionKey: TEST_SESSION_ID,
    store,
    foreignCuts: [],
    spanMode: "hint",
    ...overrides,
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
        lastApplied: { content: RESULT, hashes: ["mm11", "mm22"], removedHashes: new Set() },
      });

      const plan = await finalizeMutation(finalizeInput(state, store, cwd));

      expect(plan.resultHashes).toEqual(committedAnchors);
      expect(plan.resultLineIds).toEqual([41, 42]);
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
        lastApplied: { content: RESULT, hashes: ["mm11", "mm22"], removedHashes: new Set() },
      });
      const previewPlan = await finalizeMutation(
        finalizeInput(previewState, store, cwd, { isPreview: true }),
      );
      expect(scanDrift).not.toHaveBeenCalled();
      expect(previewPlan.appliedCount).toBe(0);
      expect(previewPlan.resultHashes).toEqual(["zz11"]);
      expect(previewPlan.resultLineIds).toEqual([]);

      const liveState = loopState({
        union: { startLine: Infinity, endLine: -Infinity, startHash: "", endHash: "" },
        editedIntervals: [EDITED_RANGE],
      });
      await finalizeMutation(finalizeInput(liveState, store, cwd));
      expect(scanDrift).not.toHaveBeenCalled();
    });
  });
});
