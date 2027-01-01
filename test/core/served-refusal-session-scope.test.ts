/**
 * Issue #132: the refusal tally beside the served hash echo gate is session-scoped and
 * bounded.
 *
 * The tally only sharpens the `(submission N×)` clause of `E_SUSPICIOUS_TEXT`
 * (rendered once in `src/domain-errors.ts`); it gates nothing. Keying it by
 * absolute path alone let two sessions sharing a path inherit each other's count and
 * let a long-running process retain one entry per refused path forever.
 *
 * CAND-13 moved it to its own module; each case here owns a private factory instance,
 * so only the end-to-end case touches the production singleton.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  createRefusalTally,
  SERVED_REFUSAL_MAX_ENTRIES,
} from "../../src/served-session/refusal-tally.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { setupIntegrationTest, useTestHome, withTempFile } from "../support/fixtures";

const REFUSED_LINE = "Ab3X│hello";
useTestHome();

let tally: ReturnType<typeof createRefusalTally>;

beforeEach(() => {
  tally = createRefusalTally();
});

describe("served-refusal tally — session scope (#132)", () => {
  it("does not share a count between two sessions refusing the same path", () => {
    const path = "/tmp/132-share.txt";
    expect(tally.trackWrite("sess-share-a", path, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-share-a", path, REFUSED_LINE)).toBe(2);
    expect(tally.trackWrite("sess-share-b", path, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-share-b", path, REFUSED_LINE)).toBe(2);
    expect(tally.size).toBe(2);
  });

  it("sharpens within one session and restarts when the refused payload changes", () => {
    const path = "/tmp/132-sharpen.txt";
    const sessionKey = "sess-sharpen";
    expect(tally.trackEdit(sessionKey, path, "Ab3X", "Cd4X", REFUSED_LINE)).toBe(1);
    expect(tally.trackEdit(sessionKey, path, "Ab3X", "Cd4X", REFUSED_LINE)).toBe(2);
    expect(tally.trackEdit(sessionKey, path, "Ab3X", "Cd4X", REFUSED_LINE)).toBe(3);
    expect(tally.trackEdit(sessionKey, path, "Ab3X", "Cd4X", "Zz9X│hello")).toBe(1);
    expect(tally.size).toBe(1);
  });

  it("clears one path without touching the session's other paths or another session", () => {
    const a = "/tmp/132-clear-a.txt";
    const b = "/tmp/132-clear-b.txt";
    expect(tally.trackWrite("sess-clear", a, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-clear", b, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-clear-other", a, REFUSED_LINE)).toBe(1);
    expect(tally.size).toBe(3);
    tally.clear("sess-clear", a);
    expect(tally.size).toBe(2);
    expect(tally.trackWrite("sess-clear", a, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-clear", b, REFUSED_LINE)).toBe(2);
    expect(tally.trackWrite("sess-clear-other", a, REFUSED_LINE)).toBe(2);
    expect(tally.size).toBe(3);
  });

  it("bounds the tally globally without draining one session first", () => {
    const sessions = Array.from({ length: 10 }, (_, index) => `sess-multi-${index}`);
    const pathOf = (pathIndex: number) => `/tmp/132-multi-${pathIndex}.txt`;
    for (let pathIndex = 0; pathIndex < 30; pathIndex++) {
      for (const sessionKey of sessions) {
        tally.trackWrite(sessionKey, pathOf(pathIndex), REFUSED_LINE);
      }
      expect(tally.size).toBeLessThanOrEqual(SERVED_REFUSAL_MAX_ENTRIES);
    }
    expect(tally.size).toBe(SERVED_REFUSAL_MAX_ENTRIES);
    for (const sessionKey of sessions) {
      expect(tally.trackWrite(sessionKey, pathOf(0), REFUSED_LINE)).toBe(1);
    }
    for (const sessionKey of sessions) {
      expect(tally.trackWrite(sessionKey, pathOf(29), REFUSED_LINE)).toBe(2);
    }
  });

  it("keeps a resubmitted refusal (LRU on touch) and evicts the head", () => {
    const sessionKey = "sess-lru";
    const touched = "/tmp/132-lru-touched.txt";
    const oldest = "/tmp/132-lru-oldest.txt";
    expect(tally.trackWrite(sessionKey, oldest, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite(sessionKey, touched, REFUSED_LINE)).toBe(1);
    for (let index = 0; index < 200; index++) {
      tally.trackWrite("sess-lru-other", `/tmp/132-lru-${index}.txt`, REFUSED_LINE);
    }
    expect(tally.trackWrite(sessionKey, touched, REFUSED_LINE)).toBe(2);
    for (let index = 200; index < 300; index++) {
      tally.trackWrite("sess-lru-other", `/tmp/132-lru-${index}.txt`, REFUSED_LINE);
    }
    expect(tally.size).toBe(SERVED_REFUSAL_MAX_ENTRIES);
    expect(tally.trackWrite(sessionKey, touched, REFUSED_LINE)).toBe(3);
    expect(tally.trackWrite(sessionKey, oldest, REFUSED_LINE)).toBe(1);
  });

  it("rejects a NUL delimiter in a session key or a path (composite-key safety)", () => {
    expect(() => tally.trackWrite("sess\0injected", "/tmp/132-nul.txt", REFUSED_LINE)).toThrow(
      TypeError,
    );
    expect(() => tally.trackWrite("sess-nul", "/tmp/132\0injected.txt", REFUSED_LINE)).toThrow(
      /NUL/,
    );
    expect(() =>
      tally.trackEdit("sess\0injected", "/tmp/132-nul.txt", "Ab3X", "Cd4X", REFUSED_LINE),
    ).toThrow(TypeError);
    expect(() => tally.clear("sess-nul", "/tmp/132\0injected.txt")).toThrow(TypeError);
    expect(tally.size).toBe(0);
  });

  it("releases one session's entries and leaves the other session resident", () => {
    const path = "/tmp/132-release.txt";
    expect(tally.trackWrite("sess-release-a", path, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-release-a", path, REFUSED_LINE)).toBe(2);
    expect(tally.trackWrite("sess-release-b", path, REFUSED_LINE)).toBe(1);
    tally.release("sess-release-a");
    expect(tally.size).toBe(1);
    expect(tally.trackWrite("sess-release-a", path, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-release-b", path, REFUSED_LINE)).toBe(2);
  });

  it("release is idempotent and silently ignores a session that holds nothing", () => {
    const path = "/tmp/132-release-idempotent.txt";
    expect(tally.trackWrite("sess-idem-kept", path, REFUSED_LINE)).toBe(1);
    expect(tally.trackWrite("sess-idem-released", path, REFUSED_LINE)).toBe(1);
    tally.release("sess-idem-released");
    tally.release("sess-idem-released");
    tally.release("never-seen");
    expect(tally.size).toBe(1);
    expect(tally.trackWrite("sess-idem-kept", path, REFUSED_LINE)).toBe(2);
  });
});

describe("served-refusal tally — two sessions, one path, end to end (#132)", () => {
  it("gives each session its own submission tally through the edit tool", async () => {
    await withTempFile("shared.txt", "one\ntwo\nthree\n", async ({ cwd }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("one\ntwo\nthree\n", join(cwd, "shared.txt"));
      const sessionA = { ...ctx, sessionManager: { getSessionId: () => "sess-132-a" } };
      const sessionB = { ...ctx, sessionManager: { getSessionId: () => "sess-132-b" } };
      await readTool.execute("r1", { file: "shared.txt" }, undefined, undefined, sessionA);
      await readTool.execute("r2", { file: "shared.txt" }, undefined, undefined, sessionB);
      const payload = {
        file: "shared.txt",
        edits: [
          {
            at: "in-place",
            anchor_from: hashes[1]!,
            anchor_to: hashes[1]!,
            text: `${hashes[1]}│two`,
          },
        ],
      } as any;

      const aFirst = await editTool
        .execute("e1", payload, undefined, undefined, sessionA)
        .catch((error: unknown) => error as Error);
      expect(aFirst.message).toContain("submission 1");
      const aSecond = await editTool
        .execute("e1", payload, undefined, undefined, sessionA)
        .catch((error: unknown) => error as Error);
      expect(aSecond.message).toContain("submission 2");
      expect(aSecond.message).not.toContain("Identical refusal");

      const bFirst = await editTool
        .execute("e1", payload, undefined, undefined, sessionB)
        .catch((error: unknown) => error as Error);
      expect(bFirst.message).toContain("submission 1");
      expect(bFirst.message).not.toContain("Identical refusal");
    });
  });
});
