import { constants } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import register from "../../index";
import { applyEditRanges, buildToolDef } from "../../src/edit";
import {
  editRequestFrom,
  normReq,
  prepareEditArguments,
  stripEditRanges,
} from "../../src/payload-contract";
import { createEditTool } from "../../src/edit-tool";
import { execute as engineExecute } from "../../src/mutation-engine/engine";
import { commitServe } from "../../src/served-session/serve-commit.js";
import {
  clearPath,
  clearSession,
  lookupAnchorLine,
  recordAnchorLine,
  retireAnchorLine,
} from "../../src/served-session/anchor-line-map";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import {
  anchorRows,
  getText,
  makeFakePiRegistry,
  setupIntegrationTest,
  testSessionManager,
  TEST_SESSION_ID,
  withTempFile,
} from "../support/fixtures";

const KEY = "range-fixture-session";
const CWD = "/virtual/range";
const TARGET = "a.ts";
const TARGET_PATH = resolve(CWD, TARGET);

type AppliedRange = { from: number; to: number } | null;
type RangedView = { edits: Array<{ range: AppliedRange }> };

function seed(anchor: string, line: number, snapshot = "snap-a", path = TARGET_PATH): void {
  recordAnchorLine(KEY, path, anchor, line, snapshot);
}

function ranges(edits: unknown[], extra: Record<string, unknown> = {}): AppliedRange[] {
  const prepared = { file: TARGET, edits, ...extra };
  const ranged = applyEditRanges(prepared, KEY, CWD) as unknown as RangedView;
  return ranged.edits.map((item) => item.range);
}

const theme = {
  fg: (_name: string, text: string) => text,
  bold: (text: string) => text,
};

describe("edit range evidence — per-item range resolution", () => {
  beforeEach(() => {
    clearSession(KEY);
  });

  it("reports the served line span for two anchors in one snapshot", () => {
    seed("aA1x", 2);
    seed("bB2y", 5);
    expect(ranges([{ at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X" }])).toEqual(
      [{ from: 2, to: 5 }],
    );
  });

  it("heals reversed anchors into min/max", () => {
    seed("aA1x", 5);
    seed("bB2y", 2);
    expect(ranges([{ at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X" }])).toEqual(
      [{ from: 2, to: 5 }],
    );
  });

  it("sends null for a map miss", () => {
    seed("aA1x", 2);
    expect(ranges([{ at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X" }])).toEqual(
      [null],
    );
  });

  it("sends null when neither anchor has a map entry", () => {
    expect(ranges([{ at: "in-place", anchor_from: "zZ9z", anchor_to: "yY8y", text: "X" }])).toEqual(
      [null],
    );
  });

  it("sends null for anchors from different snapshots", () => {
    seed("aA1x", 2, "snap-a");
    seed("bB2y", 5, "snap-b");
    expect(ranges([{ at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X" }])).toEqual(
      [null],
    );
  });

  it("sends null for every item on a dry run", () => {
    seed("aA1x", 2);
    seed("bB2y", 5);
    expect(
      ranges([{ at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X" }], {
        dry_run: true,
      }),
    ).toEqual([null]);
  });

  it("reports the single boundary line for before/after", () => {
    seed("aA1x", 3);
    seed("bB2y", 3);
    expect(ranges([{ anchor_from: "aA1x", anchor_to: "bB2y", text: "X", at: "before" }])).toEqual([
      { from: 3, to: 3 },
    ]);
  });

  it("refuses a multi-line span for before/after as no signal", () => {
    seed("aA1x", 3);
    seed("bB2y", 4);
    expect(ranges([{ anchor_from: "aA1x", anchor_to: "bB2y", text: "X", at: "after" }])).toEqual([
      null,
    ]);
  });

  it("covers the retired source span of a same-file cut", () => {
    seed("aA1x", 3);
    seed("bB2y", 3);
    seed("cC3z", 8);
    seed("dD4w", 9);
    const span = { anchor_from: "cC3z", anchor_to: "dD4w", mode: "cut" };
    expect(
      ranges([{ anchor_from: "aA1x", anchor_to: "bB2y", text_ref: span, at: "before" }]),
    ).toEqual([{ from: 3, to: 9 }]);
  });

  it("sends null when the same-file cut source is from another snapshot", () => {
    seed("aA1x", 3);
    seed("bB2y", 3);
    seed("cC3z", 8, "snap-a");
    seed("dD4w", 9, "snap-b");
    const span = { anchor_from: "cC3z", anchor_to: "dD4w", mode: "cut" };
    expect(
      ranges([{ anchor_from: "aA1x", anchor_to: "bB2y", text_ref: span, at: "before" }]),
    ).toEqual([null]);
  });

  it("sends the target file range only for a foreign cut", () => {
    seed("aA1x", 3);
    seed("bB2y", 3);
    const sourcePath = resolve(CWD, "b.ts");
    seed("cC3z", 40, "snap-a", sourcePath);
    seed("dD4w", 45, "snap-a", sourcePath);
    const span = {
      anchor_from: "cC3z",
      anchor_to: "dD4w",
      file: "b.ts",
      mode: "cut",
    };
    expect(
      ranges([{ anchor_from: "aA1x", anchor_to: "bB2y", text_ref: span, at: "before" }]),
    ).toEqual([{ from: 3, to: 3 }]);
  });

  it("never merges a model-supplied range", () => {
    seed("aA1x", 2);
    seed("bB2y", 5);
    expect(
      ranges([
        {
          at: "in-place",
          anchor_from: "aA1x",
          anchor_to: "bB2y",
          text: "X",
          range: { from: 90, to: 99 },
        },
      ]),
    ).toEqual([{ from: 2, to: 5 }]);
  });

  it("clears the hint on retire, path clear, and session clear", () => {
    seed("aA1x", 2);
    retireAnchorLine(KEY, TARGET_PATH, "aA1x");
    expect(lookupAnchorLine(KEY, TARGET_PATH, "aA1x")).toBeUndefined();

    seed("aA1x", 2);
    clearPath(KEY, TARGET_PATH);
    expect(lookupAnchorLine(KEY, TARGET_PATH, "aA1x")).toBeUndefined();

    seed("aA1x", 2);
    clearSession(KEY);
    expect(lookupAnchorLine(KEY, TARGET_PATH, "aA1x")).toBeUndefined();
  });

  it("leaves no map entry for a text-less serve commit", async () => {
    const recorder = async (): Promise<void> => {};
    await commitServe({
      sessionKey: KEY,
      path: TARGET_PATH,
      servedRows: [{ position: 0, hash: "aA1x" }],
      contentHash: "snap-a",
      spans: { kind: "rows" },
      source: "diff",
      record: { kind: "diff" },
      recorder,
    });

    expect(lookupAnchorLine(KEY, TARGET_PATH, "aA1x")).toBeUndefined();
  });
});

describe("edit range evidence — admission, preview and render", () => {
  it("admits a range and drops it from the normalized engine shape", () => {
    const args = {
      file: TARGET,
      edits: [
        {
          at: "in-place",
          anchor_from: "aA1x",
          anchor_to: "bB2y",
          text: "X",
          range: { from: 1, to: 2 },
        },
      ],
    };
    const prepared = prepareEditArguments(args) as {
      edits: Array<{ range?: unknown }>;
    };
    expect(prepared.edits[0]!.range).toEqual({ from: 1, to: 2 });
    expect(editRequestFrom(args)).not.toBeUndefined();

    const normalized = normReq(args) as { edits: Array<Record<string, unknown>> };
    expect(normalized.edits[0]).not.toHaveProperty("range");
  });

  it("folds a null range like an absent slot", () => {
    const prepared = prepareEditArguments({
      file: TARGET,
      edits: [{ at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X", range: null }],
    }) as { edits: Array<Record<string, unknown>> };
    expect(prepared.edits[0]).not.toHaveProperty("range");
  });

  it("refuses a malformed range at admission", () => {
    const base = { at: "in-place", anchor_from: "aA1x", anchor_to: "bB2y", text: "X" };
    expect(() =>
      prepareEditArguments({ file: TARGET, edits: [{ ...base, range: { from: 0, to: 1 } }] }),
    ).toThrow(/range/);
    expect(() =>
      prepareEditArguments({ file: TARGET, edits: [{ ...base, range: { from: 3, to: 2 } }] }),
    ).toThrow(/from/);
    expect(() =>
      prepareEditArguments({
        file: TARGET,
        edits: [{ ...base, range: { from: 1, to: 2, extra: true } }],
      }),
    ).toThrow(/range/);
  });

  it("strips range before admission for a direct caller", () => {
    const raw = {
      file: TARGET,
      edits: [
        {
          at: "in-place",
          anchor_from: "aA1x",
          anchor_to: "bB2y",
          text: "X",
          range: { from: 1, to: 2 },
        },
      ],
    };
    const stripped = stripEditRanges(raw) as { edits: Array<Record<string, unknown>> };
    expect(stripped.edits[0]).not.toHaveProperty("range");
  });

  it("renders a call whose raw args carry a range", () => {
    const tool = buildToolDef();
    const args = {
      file: TARGET,
      edits: [
        {
          at: "in-place",
          anchor_from: "aA1x",
          anchor_to: "bB2y",
          text: "X",
          range: { from: 1, to: 2 },
        },
      ],
    };
    expect(() =>
      tool.renderCall!(
        args,
        theme as never,
        {
          args,
          cwd: CWD,
          lastComponent: undefined,
          state: {},
          expanded: false,
        } as never,
      ),
    ).not.toThrow();
  });

  it("accepts a range through preview without changing the result", async () => {
    await withTempFile("a.ts", "aaa\nbbb\n", async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "a.ts" }, undefined, undefined, ctx);
      const hashes = await lineHashes("aaa\nbbb\n", join(cwd, "a.ts"));
      const tool = createEditTool();
      const result = await tool.preview(
        {
          file: "a.ts",
          edits: [
            {
              at: "in-place",
              anchor_from: hashes[0]!,
              anchor_to: hashes[0]!,
              text: "AAA",
              range: { from: 1, to: 1 },
            },
          ],
        },
        cwd,
        ctx,
      );
      expect(result).toHaveProperty("diff");
    });
  });
});

describe("edit range evidence — execution boundary", () => {
  it("accepts a range on a direct engine call and ignores it", async () => {
    await withTempFile("a.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "a.ts" }, undefined, undefined, ctx);
      const hashes = await lineHashes("aaa\nbbb\n", join(cwd, "a.ts"));
      const normalized = normReq({
        file: "a.ts",
        edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" }],
      });
      const mutable = normalized as unknown as { edits: Array<Record<string, unknown>> };
      mutable.edits[0]!.range = { from: 1, to: 1 };
      const result = await engineExecute(
        normalized as unknown as Parameters<typeof engineExecute>[0],
        cwd,
        {
          accessMode: constants.R_OK | constants.W_OK,
          sessionKey: TEST_SESSION_ID,
        },
      );
      expect(result.ok).toBe(true);
      expect(await readFile(path, "utf-8")).toBe("AAA\nbbb\n");
    });
  });

  it("still refuses a file changed between prepare and execute", async () => {
    await withTempFile("a.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { pi, getTool } = makeFakePiRegistry();
      register(pi);
      pi.startSession({ sessionManager: testSessionManager, cwd });
      const tool = getTool("edit");
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "a.ts" }, undefined, undefined, ctx);
      const hashes = await lineHashes("aaa\nbbb\n", join(cwd, "a.ts"));
      const prepared = tool.prepareArguments({
        file: "a.ts",
        edits: [{ at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" }],
      }) as { edits: Array<{ range?: unknown }> };
      expect(prepared.edits[0]!.range).toEqual({ from: 1, to: 1 });

      await writeFile(path, "zzz\nbbb\n", "utf-8");
      await expect(tool.execute("e1", prepared, undefined, undefined, ctx)).rejects.toThrow(
        /stale|changed|modified|no longer resolves/i,
      );
      expect(await readFile(path, "utf-8")).toBe("zzz\nbbb\n");
    });
  });

  it("accepts a resumed arg object carrying a stale range and overwrites it", () => {
    seed("aA1x", 2);
    seed("bB2y", 5);
    const resumed = JSON.parse(
      JSON.stringify({
        file: TARGET,
        edits: [
          {
            at: "in-place",
            anchor_from: "aA1x",
            anchor_to: "bB2y",
            text: "X",
            range: { from: 9, to: 9 },
          },
        ],
      }),
    ) as Record<string, unknown>;
    const prepared = prepareEditArguments(resumed);
    const ranged = applyEditRanges(prepared, KEY, CWD) as unknown as RangedView;
    expect(ranged.edits[0]!.range).toEqual({ from: 2, to: 5 });
  });
});

const e2e = process.env.PI_LENS_EDIT_RANGE_E2E === "1" ? it : it.skip;

e2e("reports a range for a >3,000-line windowed read", async () => {
  const lines = Array.from({ length: 3005 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  await withTempFile("big.ts", lines, async ({ cwd }) => {
    const { pi, getTool } = makeFakePiRegistry();
    register(pi);
    pi.startSession({ sessionManager: testSessionManager, cwd });
    const tool = getTool("edit");
    const { ctx, readTool } = setupIntegrationTest(cwd);
    const read = await readTool.execute(
      "r1",
      { file: "big.ts", windows: [{ offset: 3000, limit: 3 }] },
      undefined,
      undefined,
      ctx,
    );
    const rows = anchorRows(getText(read));
    const first = rows[0]!.split("│")[0]!;
    const last = rows[rows.length - 1]!.split("│")[0]!;
    const prepared = tool.prepareArguments({
      file: "big.ts",
      edits: [{ at: "in-place", anchor_from: first, anchor_to: last, text: "changed" }],
    }) as { edits: Array<{ range?: unknown }> };
    expect(prepared.edits[0]!.range).toEqual({ from: 3000, to: 3002 });
  });
});
