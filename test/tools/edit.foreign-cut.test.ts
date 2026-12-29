import { describe, expect, it, beforeAll } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { execute, isMutationSuccess, isMutationFailure } from "../../src/mutation-engine/index.js";
import { normReq, assertReq, type NormalizedEditRequest } from "../../src/payload-contract.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { loadHashStore } from "../../src/hash-store.js";
import {
  withTempDir,
  setupIntegrationTest,
  TEST_SESSION_ID,
  useTestHome,
} from "../support/fixtures.js";

/**
 * Ticket-04b: a `text_ref` naming another served file with `mode: "cut"` succeeds as a correlated
 * multi-file transaction — the target insert and the source retirement mutate two files under one
 * ordered commit (docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md), and
 * these tests drive the tool's own seam (normReq + assertReq, then `execute`).
 *
 * Guard history: ticket-04 item (iv) refused a foreign `mode: "cut"` in the engine pre-pass, because
 * the pre-pass collapsed every foreign reference to a copy-shaped literal with no retirement target —
 * enabling cut without a transaction would have reported success and left the source behind. That
 * refusal is deleted here deliberately; these tests are its replacement witnesses, and
 * `edit.wire-contract.test.ts` keeps the copy-path pins.
 */
useTestHome();

beforeAll(async () => {
  await initHasher();
});

function admit(raw: unknown): NormalizedEditRequest {
  const canonical = normReq(raw);
  assertReq(canonical);
  return canonical as NormalizedEditRequest;
}

const SOURCE_BEFORE = "a\nb\nc\nd\n";
const TARGET_BEFORE = "1\n2\n3\n";

const STORE_TABLE_SELECTS = {
  file_snapshots: "SELECT * FROM file_snapshots",
  served_leases: "SELECT * FROM served_leases",
  file_undo: "SELECT * FROM file_undo",
  cut_intent: "SELECT * FROM cut_intent",
  line_id_counters: "SELECT * FROM line_id_counters",
  served_session_meta: "SELECT * FROM served_session_meta",
} as const;

/**
 * The preview witness's oracle: a full serialization of every store table a live cut touches, plus
 * the id counter and session meta. Row sets are sorted so the comparison is order-insensitive; the
 * content is order-SENSITIVE where it matters — `updated_at`, `retired_at` and
 * `line_id_counters.next_id` all change on any store write.
 */
function dumpStoreState(db: DatabaseSync): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [table, select] of Object.entries(STORE_TABLE_SELECTS)) {
    const rows = db.prepare(select).all() as unknown as Record<string, unknown>[];
    out[table] = rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

async function serveBoth(cwd: string) {
  const { ctx, readTool } = setupIntegrationTest(cwd);
  await readTool.execute("r1", { file: "source.txt" }, undefined, undefined, ctx);
  await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, ctx);
  return ctx;
}

async function seed(cwd: string): Promise<void> {
  await writeFile(join(cwd, "source.txt"), SOURCE_BEFORE, "utf-8");
  await writeFile(join(cwd, "target.txt"), TARGET_BEFORE, "utf-8");
}

async function cutSpan(cwd: string, span: [string, string], targetAnchor: string) {
  return execute(
    admit({
      file: "target.txt",
      edits: [
        {
          at: "in-place",
          anchor_from: targetAnchor,
          anchor_to: targetAnchor,
          text_ref: { anchor_from: span[0], anchor_to: span[1], file: "source.txt", mode: "cut" },
        },
      ],
    }),
    cwd,
    { sessionKey: TEST_SESSION_ID },
  );
}

describe("foreign-source cut mutates both files as one transaction (ticket-04b §1)", () => {
  it("a foreign cut inserts into the target AND retires the span in the source", async () => {
    await withTempDir("foreign-cut-", async (cwd) => {
      await seed(cwd);
      await serveBoth(cwd);
      const hs = await lineHashes(SOURCE_BEFORE, join(cwd, "source.txt"));
      const ht = await lineHashes(TARGET_BEFORE, join(cwd, "target.txt"));
      const result = await cutSpan(cwd, [hs[1]!, hs[2]!], ht[0]!);
      expect(isMutationSuccess(result), "the foreign-source cut must succeed").toBe(true);
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\nc\n2\n3\n");
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nd\n");
    });
  });

  it("the response covers BOTH files: two sections, both served-block sets (§5)", async () => {
    await withTempDir("foreign-cut-response-", async (cwd) => {
      await seed(cwd);
      await serveBoth(cwd);
      const hs = await lineHashes(SOURCE_BEFORE, join(cwd, "source.txt"));
      const ht = await lineHashes(TARGET_BEFORE, join(cwd, "target.txt"));
      const result = await cutSpan(cwd, [hs[1]!, hs[2]!], ht[0]!);
      expect(isMutationSuccess(result)).toBe(true);
      if (!isMutationSuccess(result)) return;
      const text = result.toolResult.content.map((c) => c.text).join("\n");
      expect(text).toContain("Successfully edited 2 file(s)");
      const paths = result.toolResult.details.servedByPath?.map((e) => e.path) ?? [];
      expect(paths).toEqual(["target.txt", "source.txt"]);
      expect(result.toolResult.details.diff).toContain("--- target.txt ---");
      expect(result.toolResult.details.diff).toContain("--- source.txt ---");
    });
  });

  it("a cut whose SOURCE drifted after the serve rejects and writes NEITHER file", async () => {
    await withTempDir("foreign-cut-drift-", async (cwd) => {
      await seed(cwd);
      await serveBoth(cwd);
      const hs = await lineHashes(SOURCE_BEFORE, join(cwd, "source.txt"));
      const ht = await lineHashes(TARGET_BEFORE, join(cwd, "target.txt"));
      await writeFile(join(cwd, "source.txt"), "a\nB\nc\nd\n", "utf-8");
      const result = await cutSpan(cwd, [hs[1]!, hs[2]!], ht[0]!);
      expect(isMutationFailure(result), "the drifted leased span must refuse").toBe(true);
      if (!isMutationFailure(result)) return;
      expect(result.code).toBe("E_UNVERIFIED_RANGE");
      expect(result.message).toContain("source.txt");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\nB\nc\nd\n");
    });
  });

  it("two items cutting OVERLAPPING source spans abort with no write anywhere", async () => {
    await withTempDir("foreign-cut-overlap-", async (cwd) => {
      await seed(cwd);
      await writeFile(join(cwd, "target.txt"), "1\n2\n3\n4\n5\n", "utf-8");
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "source.txt" }, undefined, undefined, ctx);
      await readTool.execute("r2", { file: "target.txt" }, undefined, undefined, ctx);
      const hs = await lineHashes(SOURCE_BEFORE, join(cwd, "source.txt"));
      const ht = await lineHashes("1\n2\n3\n4\n5\n", join(cwd, "target.txt"));
      const result = await execute(
        admit({
          file: "target.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: ht[0]!,
              anchor_to: ht[0]!,
              text_ref: {
                anchor_from: hs[0]!,
                anchor_to: hs[2]!,
                file: "source.txt",
                mode: "cut",
              },
            },
            {
              at: "in-place",
              anchor_from: ht[1]!,
              anchor_to: ht[1]!,
              text_ref: {
                anchor_from: hs[1]!,
                anchor_to: hs[3]!,
                file: "source.txt",
                mode: "cut",
              },
            },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID },
      );
      expect(isMutationFailure(result), "overlapping source spans must abort").toBe(true);
      if (!isMutationFailure(result)) return;
      expect(result.code).toBe("E_BATCH_ABORT");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("1\n2\n3\n4\n5\n");
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
    });
  });

  it("the source retirement write shares the canonical serializer: CRLF source keeps CRLF", async () => {
    await withTempDir("foreign-cut-crlf-", async (cwd) => {
      await writeFile(join(cwd, "source.txt"), "a\r\nb\r\nc\r\n", "utf-8");
      await writeFile(join(cwd, "target.txt"), TARGET_BEFORE, "utf-8");
      await serveBoth(cwd);
      const hs = await lineHashes("a\nb\nc\n", join(cwd, "source.txt"));
      const ht = await lineHashes(TARGET_BEFORE, join(cwd, "target.txt"));
      const result = await cutSpan(cwd, [hs[1]!, hs[1]!], ht[0]!);
      expect(isMutationSuccess(result)).toBe(true);
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe("a\r\nc\r\n");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe("b\n2\n3\n");

      if (!isMutationSuccess(result)) return;
      const text = result.toolResult.content.map((c) => c.text).join("\n");
      expect(text).not.toContain("W_EOL_REWRITTEN");
    });
  });

  it("a noPersist preview touches NEITHER file NOR the store: table state before == after", async () => {
    await withTempDir("foreign-cut-preview-", async (cwd) => {
      await seed(cwd);
      await serveBoth(cwd);
      const hs = await lineHashes(SOURCE_BEFORE, join(cwd, "source.txt"));
      const ht = await lineHashes(TARGET_BEFORE, join(cwd, "target.txt"));
      const store = await loadHashStore();
      const stateBefore = dumpStoreState(store.db);
      const result = await execute(
        admit({
          file: "target.txt",
          edits: [
            {
              at: "in-place",
              anchor_from: ht[1]!,
              anchor_to: ht[1]!,
              text_ref: {
                anchor_from: hs[0]!,
                anchor_to: hs[1]!,
                file: "source.txt",
                mode: "cut",
              },
            },
          ],
        }),
        cwd,
        { sessionKey: TEST_SESSION_ID, noPersist: true },
      );
      expect(
        isMutationSuccess(result),
        "the preview must still compute the target-side result",
      ).toBe(true);
      if (!isMutationSuccess(result)) return;
      expect(result.result).toBe("1\na\nb\n3\n");
      expect(await readFile(join(cwd, "target.txt"), "utf-8")).toBe(TARGET_BEFORE);
      expect(await readFile(join(cwd, "source.txt"), "utf-8")).toBe(SOURCE_BEFORE);
      expect(dumpStoreState(store.db)).toEqual(stateBefore);
    });
  });
});
