/**
 * Direct entry points for the four lifecycle families and the moved bash-view notice state.
 * Each family is constructed with only the deps it uses, so a family that reaches for another
 * family's dep fails here instead of passing on the 14-field union. The notice test pins the
 * only state whose address moved in the split: one Set, re-armed once per session.
 */
import { describe, expect, it, vi } from "vitest";
import { createLifecycleHooks, type ToolResultEvent } from "../../src/lifecycle-hooks/index.js";
import {
  BASH_VIEW_FIRST_NOTICE,
  notifyBashViewOnce,
  resetBashViewNotice,
} from "../../src/lifecycle-hooks/bash-notice.js";
import { createBashHooks } from "../../src/lifecycle-hooks/bash.js";
import { createEditHooks } from "../../src/lifecycle-hooks/edit.js";
import { createSessionStartHooks } from "../../src/lifecycle-hooks/session.js";
import { createWriteHooks } from "../../src/lifecycle-hooks/write.js";

function ctx() {
  return {
    cwd: "/tmp",
    sessionManager: { getSessionId: () => "test-session" },
    ui: { notify: vi.fn() },
  };
}

describe("lifecycle family entries", () => {
  it("session start entry propagates a hasher failure and swallows a prune failure", async () => {
    const failingHasher = createSessionStartHooks({
      initHasher: async () => {
        throw new Error("hash boom");
      },
      pruneMissingAll: async () => {},
    });
    await expect(failingHasher.onSessionStart({}, ctx())).rejects.toThrow("hash boom");

    const failingPrune = createSessionStartHooks({
      initHasher: async () => ({}) as never,
      pruneMissingAll: async () => {
        throw new Error("prune boom");
      },
    });
    await expect(failingPrune.onSessionStart({}, ctx())).resolves.toBeUndefined();
  });

  it("write entry reports an auto-read failure instead of throwing", async () => {
    const recordDiffServes = vi.fn(async () => {});
    const hooks = createWriteHooks({
      clearUndo: async () => {},
      resolveTarget: async (path: string) => path,
      toCwd: (path: string) => path,
      valAccess: async () => {},
      loadFileKindAndText: async () => ({ kind: "text", text: "hi" }),
      readNormFile: async () => {
        throw new Error("read boom");
      },
      recordDiffServes,
      sessionKeyFor: () => "sk",
    });
    const result = await hooks.onWrite(
      {
        toolName: "write",
        isError: false,
        input: { path: "/tmp/x.ts" },
        content: [{ type: "text", text: "ok" }],
      },
      ctx(),
    );
    expect(result?.content[1]?.text).toContain("[Auto-read failed: read boom]");
    expect(recordDiffServes).not.toHaveBeenCalled();
  });

  it("edit entry returns early for a noop without finalizing or recording", async () => {
    const finalizeToolResult = vi.fn();
    const recordDiffServes = vi.fn(async () => {});
    const resolveTarget = vi.fn(async (path: string) => path);
    const hooks = createEditHooks({
      finalizeToolResult,
      recordDiffServes,
      resolveTarget,
      toCwd: (path: string) => path,
      sessionKeyFor: () => "sk",
    });
    const result = await hooks.onEdit(
      {
        toolName: "edit",
        isError: false,
        input: { path: "/tmp/x.ts" },
        details: {
          diff: "1 AAA│a",
          metrics: { classification: "noop", edits_attempted: 1, edits_noop: 1, warnings: 0 },
          servedByPath: [
            {
              path: "/tmp/x.ts",
              servedRows: [{ position: 0, hash: "AAAA" }],
              contentHash: "hash",
            },
          ],
        },
      },
      ctx(),
    );
    expect(result).toBeUndefined();
    expect(finalizeToolResult).not.toHaveBeenCalled();
    expect(recordDiffServes).not.toHaveBeenCalled();
  });

  it("edit entry forwards mirrorOnly and contentHash on both serve branches", async () => {
    const recordDiffServes = vi.fn(async (_input: unknown) => {});
    const finalizeToolResult = vi.fn((details: never) => {
      const d = details as {
        servedByPath?: Array<{ servedRows: Array<{ position: number; hash: string }> }>;
      };
      return {
        content: [{ type: "text", text: "ok" }],
        servedRows: d.servedByPath ? [] : [{ position: 0, hash: "AAAA" }],
      };
    });
    const hooks = createEditHooks({
      finalizeToolResult: finalizeToolResult as never,
      recordDiffServes,
      resolveTarget: async (path: string) => path,
      toCwd: (path: string) => path,
      sessionKeyFor: () => "sk",
    });
    // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — servedByPath branch: mirror-only with the entry's content hash, so removing either forward (edit.ts branch or serve-commit forwarding) fails here.
    await hooks.onEdit(
      {
        toolName: "edit",
        isError: false,
        input: { path: "/tmp/x.ts" },
        details: {
          diff: "1 AAA│a",
          metrics: { classification: "modified" },
          servedByPath: [
            {
              path: "/tmp/x.ts",
              servedRows: [{ position: 0, hash: "AAAA" }],
              contentHash: "hash-by-path",
              resultLineCount: 1,
              firstChangedLine: 1,
              lastChangedLine: 1,
            },
          ],
        },
      } as never,
      ctx(),
    );
    expect(recordDiffServes).toHaveBeenCalledTimes(1);
    expect(recordDiffServes.mock.calls[0]![0]).toMatchObject({
      mirrorOnly: true,
      contentHash: "hash-by-path",
    });
    // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — flat branch: mirror-only with the details' content hash.
    recordDiffServes.mockClear();
    await hooks.onEdit(
      {
        toolName: "edit",
        isError: false,
        input: { path: "/tmp/x.ts" },
        details: {
          diff: "1 AAA│a",
          metrics: { classification: "modified" },
          contentHash: "hash-flat",
          resultLineCount: 1,
          firstChangedLine: 1,
          lastChangedLine: 1,
        },
      } as never,
      ctx(),
    );
    expect(recordDiffServes).toHaveBeenCalledTimes(1);
    expect(recordDiffServes.mock.calls[0]![0]).toMatchObject({
      mirrorOnly: true,
      contentHash: "hash-flat",
    });
  });

  it("bash entry passes a truncated result through without resolving a target", async () => {
    const resolveTarget = vi.fn(async (path: string) => path);
    const hooks = createBashHooks({ resolveTarget });
    const event = {
      toolName: "bash",
      isError: false,
      input: { command: "cat a.ts" },
      details: { truncation: {} },
    } as unknown as ToolResultEvent;
    const result = await hooks.onBash(event, ctx());
    expect(result).toBeUndefined();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("bash view notice fires once per session and re-arms on session start", async () => {
    delete process.env.PI_HASHLINE_DEBUG;
    resetBashViewNotice();
    const c = ctx();
    notifyBashViewOnce(c, "s1");
    notifyBashViewOnce(c, "s1");
    expect(c.ui.notify).toHaveBeenCalledTimes(1);
    expect(c.ui.notify).toHaveBeenCalledWith(BASH_VIEW_FIRST_NOTICE, "warning");

    const hooks = createLifecycleHooks({
      initHasher: async () => ({}) as never,
      pruneMissingAll: async () => {},
    });
    await hooks.onSessionStart({}, ctx());
    notifyBashViewOnce(c, "s1");
    expect(c.ui.notify).toHaveBeenCalledTimes(2);
    notifyBashViewOnce(c, "s2");
    expect(c.ui.notify).toHaveBeenCalledTimes(3);
  });
});
