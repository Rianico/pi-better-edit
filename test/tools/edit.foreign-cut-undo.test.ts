/**
 * The correlated undo of a cut (ticket-04b §4): both files share one `file_undo.transaction_id`,
 * so undo of EITHER reverts BOTH or fails closed with no partial revert. Staleness is the
 * existing `E_UNDO_STALE` code (unchanged registry member, MODEL audience) extended to every
 * file of the transaction, and the payload names the member that broke freshness.
 */
import { describe, expect, it, beforeAll } from "vitest";
import { readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { execute, isMutationSuccess } from "../../src/mutation-engine/index.js";
import { normReq, assertReq, type NormalizedEditRequest } from "../../src/payload-contract.js";
import { getUndo } from "../../src/edit-undo.js";
import { resolveTarget } from "../../src/fs-write.js";
import { listCutIntentsAsync, readUndoTransaction } from "../../src/undo-store.js";
import {
  withTempDir,
  setupIntegrationTest,
  TEST_SESSION_ID,
  useTestHome,
  getText,
} from "../support/fixtures.js";

useTestHome();

beforeAll(async () => {
  await initHasher();
});

const SOURCE_BEFORE = "a\nb\nc\nd\n";
const TARGET_BEFORE = "1\n2\n3\n";

function admit(raw: unknown): NormalizedEditRequest {
  const canonical = normReq(raw);
  assertReq(canonical);
  return canonical as NormalizedEditRequest;
}

async function cutThrough(cwd: string, session?: unknown) {
  const { ctx, readTool, editTool, undoTool } = setupIntegrationTest(cwd);
  const actor = session ?? ctx;
  await writeFile(join(cwd, "source.txt"), SOURCE_BEFORE, "utf-8");
  await writeFile(join(cwd, "target.txt"), TARGET_BEFORE, "utf-8");
  await readTool.execute("r1", { file: "source.txt" }, undefined, undefined, actor);
  await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, actor);
  const hs = await lineHashes(SOURCE_BEFORE, join(cwd, "source.txt"));
  const ht = await lineHashes(TARGET_BEFORE, join(cwd, "target.txt"));
  await editTool.execute(
    "e1",
    {
      file: "target.txt",
      edits: [
        {
          at: "in-place",
          anchor_from: ht[0]!,
          anchor_to: ht[0]!,
          text_ref: { anchor_from: hs[1]!, anchor_to: hs[2]!, file: "source.txt", mode: "cut" },
        },
      ],
    },
    undefined,
    undefined,
    actor,
  );
  expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
  expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\n");
  return { ctx: actor, undo: undoTool, readTool, editTool };
}

describe("correlated undo of a cut transaction (ticket-04b §4)", () => {
  it("undoing the SOURCE reverts BOTH files of the transaction", async () => {
    await withTempDir("cut-undo-source-", async (cwd) => {
      const { ctx, undo } = await cutThrough(cwd);
      const result = await undo.execute("u1", { path: "source.txt" }, undefined, undefined, ctx);
      expect(result.isError, getText(result)).toBeFalsy();
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
    });
  });

  it("undoing the TARGET reverts BOTH files of the transaction", async () => {
    await withTempDir("cut-undo-target-", async (cwd) => {
      const { ctx, undo } = await cutThrough(cwd);
      const result = await undo.execute("u1", { path: "target.txt" }, undefined, undefined, ctx);
      expect(result.isError, getText(result)).toBeFalsy();
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
    });
  });

  it("an outside change to the other member fails undo closed, naming it, with no partial revert", async () => {
    await withTempDir("cut-undo-stale-", async (cwd) => {
      const { ctx, undo } = await cutThrough(cwd);
      await writeFile(join(cwd, "source.txt"), "a\nd\nINJECTED\n", "utf-8");
      const result = await undo.execute("u1", { path: "target.txt" }, undefined, undefined, ctx);
      expect(result.isError, "a stale transaction member must refuse the whole undo").toBe(true);
      const text = getText(result);
      expect(text).toContain("E_UNDO_STALE");
      expect(text).toContain("source.txt");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
    });
  });

  it("a deleted member arm: undo fails closed naming the deleted file", async () => {
    await withTempDir("cut-undo-deleted-", async (cwd) => {
      const { ctx, undo } = await cutThrough(cwd);
      await rm(join(cwd, "source.txt"));
      const result = await undo.execute("u1", { path: "target.txt" }, undefined, undefined, ctx);
      expect(result.isError, "a deleted transaction member must refuse the whole undo").toBe(true);
      const text = getText(result);
      expect(text).toContain("E_UNDO_STALE");
      expect(text).toContain("source.txt");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
    });
  });

  it("a crash mid-revert: typed refusal, no row cleared, revert intent durable, next run finishes the revert", async () => {
    await withTempDir("cut-undo-crash-", async (cwd) => {
      const { ctx, undo, readTool } = await cutThrough(cwd);
      const targetReal = await resolveTarget(join(cwd, "target.txt"));
      const sourceReal = await resolveTarget(join(cwd, "source.txt"));
      const txnId = (await getUndo(targetReal, TEST_SESSION_ID))?.transactionId;
      expect(typeof txnId).toBe("string");
      let seamFired = false;
      (
        ctx as { onUndoBetweenWrites?: (committedAbsolutePath: string) => void }
      ).onUndoBetweenWrites = () => {
        seamFired = true;
        chmodSync(cwd, 0o500);
        throw new Error("injected P2-1 crash after the first member revert");
      };
      const result = await undo.execute("u1", { path: "target.txt" }, undefined, undefined, ctx);
      chmodSync(cwd, 0o755);

      expect(seamFired, "the undo write seam must fire inside the revert window").toBe(true);
      expect(result.isError, "a defeated revert must refuse, not escape raw").toBe(true);
      const text = getText(result);
      expect(text).toContain("E_UNDO_REVERT_FAILED");
      expect(text, "the code must select the retry: the refusal names the repair").toContain(
        "repair",
      );

      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
      expect(
        (await getUndo(sourceReal, TEST_SESSION_ID))?.transactionId,
        "no undo row may be cleared",
      ).toBe(txnId);
      expect((await getUndo(targetReal, TEST_SESSION_ID))?.transactionId).toBe(txnId);
      const intent = (await listCutIntentsAsync()).find((i) => i.txnId === txnId);
      expect(intent?.direction, "the revert-intent record must be durable").toBe("revert");

      const retry = await undo.execute("u2", { path: "target.txt" }, undefined, undefined, ctx);
      expect(getText(retry)).toContain("E_UNDO_STALE");
      expect(getText(retry)).not.toContain("No undo history");

      await writeFile(join(cwd, "misc.txt"), "m\nn\n", "utf-8");
      await readTool.execute("r9", { file: "misc.txt" }, undefined, undefined, ctx);
      const hm = await lineHashes("m\nn\n", join(cwd, "misc.txt"));
      const trigger = await execute(
        admit({
          file: "misc.txt",
          edits: [{ at: "in-place", anchor_from: hm[1]!, anchor_to: hm[1]!, text: "N" }],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationSuccess(trigger), "the repair trigger edit must succeed").toBe(true);

      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(await getUndo(targetReal, TEST_SESSION_ID)).toBeUndefined();
      expect(await getUndo(sourceReal, TEST_SESSION_ID)).toBeUndefined();
      expect((await listCutIntentsAsync()).find((i) => i.txnId === txnId)).toBeUndefined();
    });
  });

  it("the revert intent is durable BEFORE the first revert write", async () => {
    await withTempDir("cut-undo-intent-order-", async (cwd) => {
      const { ctx, undo } = await cutThrough(cwd);
      const observed: { intents: number; target: string; source: string }[] = [];
      (ctx as { onBeforeUndoWrites?: () => void | Promise<void> }).onBeforeUndoWrites =
        async () => {
          observed.push({
            intents: (await listCutIntentsAsync()).length,
            target: await readFile(join(cwd, "target.txt"), "utf-8"),
            source: await readFile(join(cwd, "source.txt"), "utf-8"),
          });
        };
      const result = await undo.execute("u1", { path: "target.txt" }, undefined, undefined, ctx);
      expect(result.isError, getText(result)).toBeFalsy();
      expect(observed).toHaveLength(1);
      expect(observed[0]!.intents).toBeGreaterThanOrEqual(1);
      expect(observed[0]!.target, "no revert byte may have landed when the intent was read").toBe(
        "b\nc\n2\n3\n",
      );
      expect(observed[0]!.source).toBe("a\nd\n");
    });
  });

  it("an unexpected failure in the correlated revert surfaces as the [MODEL] E_UNKNOWN envelope", async () => {
    await withTempDir("cut-undo-eisdir-", async (cwd) => {
      const { ctx, undo } = await cutThrough(cwd);
      await rm(join(cwd, "source.txt"));
      await mkdir(join(cwd, "source.txt"));
      const result = await undo.execute("u1", { path: "target.txt" }, undefined, undefined, ctx);
      expect(result.isError, "an unexpected filesystem failure must not escape raw").toBe(true);
      const text = getText(result);
      expect(text).toContain("[MODEL]");
      expect(text).toContain("E_UNKNOWN");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
      await expect(readFile(join(cwd, "source.txt"))).rejects.toThrow(/EISDIR/);
    });
  });
});

function ctxFor(cwd: string, id: string): unknown {
  return { cwd, ui: { notify() {} }, sessionManager: { getSessionId: () => id } };
}

describe("cut transactions are scoped to the cutter (#367)", () => {
  it("B cannot read A's transaction rows, and its undo sees only its own entries", async () => {
    await withTempDir("cut-scope-reader-", async (cwd) => {
      const sessionA = ctxFor(cwd, "cut-reader-A");
      const sessionB = ctxFor(cwd, "cut-reader-B");
      const { undo } = await cutThrough(cwd, sessionA);
      const targetReal = await resolveTarget(join(cwd, "target.txt"));
      const sourceReal = await resolveTarget(join(cwd, "source.txt"));

      const txnId = (await getUndo(targetReal, "cut-reader-A"))?.transactionId;
      expect(typeof txnId).toBe("string");
      expect(await readUndoTransaction(txnId!, "cut-reader-B")).toEqual([]);

      const bUndo = await undo.execute(
        "u1",
        { path: "target.txt" },
        undefined,
        undefined,
        sessionB,
      );
      expect(bUndo.isError).toBe(true);
      expect(getText(bUndo)).toContain("No undo history");
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\n");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");

      const aUndo = await undo.execute(
        "u2",
        { path: "target.txt" },
        undefined,
        undefined,
        sessionA,
      );
      expect(aUndo.isError, getText(aUndo)).toBeFalsy();
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
      expect(await getUndo(sourceReal, "cut-reader-A")).toBeUndefined();
      expect(await getUndo(targetReal, "cut-reader-A")).toBeUndefined();
    });
  });

  it("a peer edit of a cut member refuses the cutter's correlated undo and writes nothing", async () => {
    await withTempDir("cut-scope-stale-", async (cwd) => {
      const sessionA = ctxFor(cwd, "cut-stale-A");
      const sessionB = ctxFor(cwd, "cut-stale-B");
      const { undo, readTool, editTool } = await cutThrough(cwd, sessionA);

      await readTool.execute("r3", { file: "target.txt" }, undefined, undefined, sessionB);
      const hb = await lineHashes("b\nc\n2\n3\n", join(cwd, "target.txt"));
      await editTool.execute(
        "e2",
        {
          file: "target.txt",
          edits: [{ at: "in-place", anchor_from: hb[2]!, anchor_to: hb[2]!, text: "TWO" }],
        },
        undefined,
        undefined,
        sessionB,
      );
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\nTWO\n3\n");

      const result = await undo.execute(
        "u1",
        { path: "target.txt" },
        undefined,
        undefined,
        sessionA,
      );
      expect(result.isError, "a peer-changed member must refuse the whole revert").toBe(true);
      const text = getText(result);
      expect(text).toContain("E_UNDO_STALE");
      expect(text).toContain("target.txt");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\nTWO\n3\n");
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\n");

      const sourceReal = await resolveTarget(join(cwd, "source.txt"));
      expect(
        await getUndo(sourceReal, "cut-stale-A"),
        "a conflict keeps the cutter's member entries",
      ).toBeDefined();

      const bUndo = await undo.execute(
        "u2",
        { path: "target.txt" },
        undefined,
        undefined,
        sessionB,
      );
      expect(bUndo.isError, getText(bUndo)).toBeFalsy();
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");

      const aRetry = await undo.execute(
        "u3",
        { path: "target.txt" },
        undefined,
        undefined,
        sessionA,
      );
      expect(aRetry.isError, getText(aRetry)).toBeFalsy();
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
    });
  });
});
