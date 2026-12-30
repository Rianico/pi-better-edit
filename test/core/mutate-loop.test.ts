import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadHashStore } from "../../src/hash-store.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { resEdit } from "../../src/hashline/resolve.js";
import type { MutateLoopInput } from "../../src/mutation-engine/mutate-loop.js";
import { TurnFileState } from "../../src/mutation-engine/turn-state.js";
import { createSessionHandle } from "../../src/served-session/session.js";
import type { NormalizedEditItem } from "../../src/payload-contract.js";
import {
  anchorRows,
  extractHash,
  getText,
  setupIntegrationTest,
  TEST_SESSION_ID,
  withTempDir,
} from "../support/fixtures.js";

const { runMutateLoop } = await import("../../src/mutation-engine/mutate-loop.js");

interface ServedFile {
  absolutePath: string;
  hashes: string[];
  store: Awaited<ReturnType<typeof loadHashStore>>;
}

async function serveFile(cwd: string, content: string): Promise<ServedFile> {
  await writeFile(join(cwd, "sample.ts"), content, "utf-8");
  const { ctx, readTool } = setupIntegrationTest(cwd);
  const read = await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
  const hashes = anchorRows(getText(read as { content: Array<{ text?: string }> })).map(
    extractHash,
  );
  return { absolutePath: join(cwd, "sample.ts"), hashes, store: await loadHashStore() };
}

async function loopInput(
  served: ServedFile,
  originalNormalized: string,
  items: NormalizedEditItem[],
  parsed: MutateLoopInput["parsed"],
): Promise<MutateLoopInput> {
  const handle = createSessionHandle(TEST_SESSION_ID, served.absolutePath, served.store);
  const canonDigests = await handle.loadCanonDigests().catch(() => []);
  const blockedHashes = await handle.loadBlockedHashes().catch(() => undefined);
  const turn = new TurnFileState({
    store: served.store,
    sessionKey: TEST_SESSION_ID,
    absolutePath: served.absolutePath,
    content: originalNormalized,
    anchors: served.hashes,
    served: served.hashes,
    canonDigests,
    retiredHashes: [],
    ...(blockedHashes !== undefined ? { blockedHashes } : {}),
    isPreview: false,
  });
  return {
    path: "sample.ts",
    items,
    parsed,
    turn,
    mode: "general",
    spanMode: "hint",
  };
}

describe("mutate loop stage (CAND-15)", () => {
  beforeAll(async () => {
    await initHasher();
  });

  it("grows the batch's blocked hashes from each applied item so a later item sees the removal", async () => {
    const content = "aaa\nbbb\nccc\n";
    await withTempDir("mutate-loop-blocked-", async (cwd) => {
      const served = await serveFile(cwd, content);
      const [aaa, bbb] = served.hashes;
      const items: NormalizedEditItem[] = [
        {
          target: { anchor_from: bbb!, anchor_to: bbb! },
          at: "in-place",
          payload: { kind: "literal", text: "" },
        },
        {
          target: { anchor_from: aaa!, anchor_to: aaa! },
          at: "after",
          payload: { kind: "literal", text: "bbb" },
        },
      ];
      const parsed = [
        { edit: resEdit({ anchor_from: bbb!, anchor_to: bbb!, text: "" }) },
        { edit: resEdit({ anchor_from: aaa!, anchor_to: aaa!, text: "bbb", placement: "after" }) },
      ] as const;

      const state = await runMutateLoop(await loopInput(served, content, items, [...parsed]));

      expect(state.removedHashes.has(bbb!)).toBe(true);
      expect(state.hashes[1]).not.toBe(bbb);
      expect(state.appliedCount).toBe(2);
    });
  });

  it("counts a noop insert as a noop warning and never as a never-served hint", async () => {
    const content = "aaa\nbbb\nccc\n";
    await withTempDir("mutate-loop-noop-", async (cwd) => {
      const served = await serveFile(cwd, content);
      const [aaa] = served.hashes;
      const items: NormalizedEditItem[] = [
        {
          target: { anchor_from: aaa!, anchor_to: aaa! },
          at: "after",
          payload: { kind: "empty" },
        },
      ];

      const state = await runMutateLoop(
        await loopInput(served, content, items, [{ noopInsert: true }]),
      );

      expect(state.noopCount).toBe(1);
      expect(state.warnings.filter((warning) => warning.includes("W_NOOP_INSERT"))).toHaveLength(1);
      expect(state.warnings.some((warning) => warning.includes("W_NEVER_SERVED_SHAPE"))).toBe(
        false,
      );
      expect(state.hashes).toEqual(served.hashes);
    });
  });

  it("reports a move's retired source as an edited interval beside the target range", async () => {
    const content = "aaa\nbbb\nccc\nddd\n";
    await withTempDir("mutate-loop-move-", async (cwd) => {
      const served = await serveFile(cwd, content);
      const [aaa, bbb, , ddd] = served.hashes;
      const items: NormalizedEditItem[] = [
        {
          target: { anchor_from: ddd!, anchor_to: ddd! },
          at: "after",
          payload: { kind: "literal", text: "bbb" },
        },
      ];
      const parsed = [
        {
          edit: resEdit({
            anchor_from: ddd!,
            anchor_to: ddd!,
            text: "bbb",
            placement: "after",
            source: { anchor_from: bbb!, anchor_to: bbb!, retire: true },
          }),
        },
      ];

      const state = await runMutateLoop(await loopInput(served, content, items, parsed));

      expect(state.editedIntervals).toHaveLength(2);
      const retiredSource = state.editedIntervals[1]!;
      expect(retiredSource.startLine).toBe(2);
      expect(retiredSource.endLine).toBe(2);
      expect(retiredSource.startHash).toBe(bbb);
      expect(retiredSource.endHash).toBe(bbb);
      expect(aaa).toBe(served.hashes[0]);
    });
  });
});
