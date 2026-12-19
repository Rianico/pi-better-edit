import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { withTempFile, setupIntegrationTest, getText, extractHash } from "../support/fixtures.js";
import { loadHashStore } from "../../src/hash-store.js";
import { createSessionHandle, sessionKeyFor } from "../../src/served-session/session.js";

/** The unified batch-rejection verdict line every multi-item rejection carries (spec #329 §4). */
const BATCH_VERDICT =
  /^\[MODEL\] Batch rejected: \d+ of \d+ edits? failed; nothing was written\.$/m;

async function servedHashes(ctx: unknown, readTool: any, path: string): Promise<string[]> {
  const result = await readTool.execute("r1", { file: path }, undefined, undefined, ctx);
  return getText(result)
    .split("\n")
    .filter((line) => /^[A-Za-z0-9]{4}│/.test(line))
    .map(extractHash);
}

describe("batch legacy blocked-hashes atomicity (#117)", () => {
  it("a batch that fails on a later item leaves the legacy blocked-hashes set unchanged", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempFile("legacy-fail.txt", content, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await servedHashes(ctx, readTool, "legacy-fail.txt");
      const store = await loadHashStore();
      const sessionKey = sessionKeyFor(
        ctx as unknown as { sessionManager?: { getSessionId(): string } },
      );
      const before = await createSessionHandle(sessionKey, path, store).loadBlockedHashes();
      expect([...before]).toEqual([]);

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "legacy-fail.txt",
            edits: [
              { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
              {
                at: "in-place",
                anchor_from: hashes[1]!,
                anchor_to: hashes[1]!,
                text: `${hashes[1]}│beta`,
              },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("[E_SUSPICIOUS_TEXT]");
      expect(rejection.message).toMatch(BATCH_VERDICT);
      expect(await readFile(path, "utf-8")).toBe(content);

      const after = await createSessionHandle(sessionKey, path, store).loadBlockedHashes();
      expect([...after].sort()).toEqual([...before].sort());

      const retry = await editTool.execute(
        "e2",
        {
          file: "legacy-fail.txt",
          edits: [
            { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(retry)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("ALPHA\nbeta\ngamma\n");
    });
  });

  it("a successful batch retires the removed hashes into the legacy blocked-hashes set", async () => {
    const content = "alpha\nbeta\ngamma\n";
    await withTempFile("legacy-ok.txt", content, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await servedHashes(ctx, readTool, "legacy-ok.txt");
      const removedFirst = hashes[0]!;
      const removedLast = hashes[2]!;

      await editTool.execute(
        "e1",
        {
          file: "legacy-ok.txt",
          edits: [
            { at: "in-place", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
            { at: "in-place", anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "GAMMA" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(await readFile(path, "utf-8")).toBe("ALPHA\nbeta\nGAMMA\n");
      const store = await loadHashStore();
      const sessionKey = sessionKeyFor(
        ctx as unknown as { sessionManager?: { getSessionId(): string } },
      );
      const blockedHashes = await createSessionHandle(sessionKey, path, store).loadBlockedHashes();
      expect(blockedHashes.has(removedFirst)).toBe(true);
      expect(blockedHashes.has(removedLast)).toBe(true);
    });
  });

  it("a batch over duplicate lines keeps the surviving twin's anchor and blocks the removed one", async () => {
    const content = "dup\nmid\ndup\n";
    await withTempFile("legacy-dup.txt", content, async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const [removedDup, removedMid, survivingDup] = await servedHashes(
        ctx,
        readTool,
        "legacy-dup.txt",
      );
      expect(removedDup).not.toBe(survivingDup);

      await editTool.execute(
        "e1",
        {
          file: "legacy-dup.txt",
          edits: [
            { at: "in-place", anchor_from: removedDup!, anchor_to: removedDup!, text: "" },
            { at: "in-place", anchor_from: removedMid!, anchor_to: removedMid!, text: "MID" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(await readFile(path, "utf-8")).toBe("MID\ndup\n");
      const store = await loadHashStore();
      const sessionKey = sessionKeyFor(
        ctx as unknown as { sessionManager?: { getSessionId(): string } },
      );
      const blockedHashes = await createSessionHandle(sessionKey, path, store).loadBlockedHashes();
      expect(blockedHashes.has(removedDup!)).toBe(true);
      expect(blockedHashes.has(removedMid!)).toBe(true);

      const readBack = await readTool.execute(
        "r2",
        { file: "legacy-dup.txt" },
        undefined,
        undefined,
        ctx,
      );
      const rows = getText(readBack)
        .split("\n")
        .filter((line) => /^[A-Za-z0-9]{4}│/.test(line))
        .map((line) => ({ hash: extractHash(line), text: line.slice(5) }));
      expect(rows.find((row) => row.text === "dup")?.hash).toBe(survivingDup);
      expect(rows.find((row) => row.text === "MID")?.hash).not.toBe(removedMid);
      await expect(
        editTool.execute(
          "e2",
          {
            file: "legacy-dup.txt",
            edits: [
              { at: "in-place", anchor_from: removedDup!, anchor_to: removedDup!, text: "REVIVED" },
            ],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_TARGET_LOST/);
      expect(await readFile(path, "utf-8")).toBe("MID\ndup\n");
    });
  });
});
