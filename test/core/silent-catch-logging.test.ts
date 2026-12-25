import { readFileSync } from "node:fs";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import { initHasher } from "../../src/hashline/hasher.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { createSessionHandle } from "../../src/served-session/session.js";
import * as snapshotStore from "../../src/snapshot-store";
import {
  addServedSpanObserver,
  clearServedSpanObserversForTests,
  notifyServedSpans,
} from "../../src/served-spans.js";
import {
  getWritableTempRoot,
  materializedLineHashes,
  setupIntegrationTest,
  getText,
  withTempFile,
  readDiagnostics,
} from "../support/fixtures.js";

/**
 * The sink's contract is the file, not the console: an assertion on `console.error` would re-assert
 * the fd-1/2 write the sink exists to remove (the terminal belongs to Pi's renderer).
 */
function diagnosticMessages(match: RegExp): string[] {
  return readDiagnostics()
    .map((record) => record.message)
    .filter((message) => match.test(message));
}

beforeAll(async () => {
  await initHasher();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "silent-catch-121-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  vi.stubEnv("PI_BETTER_EDIT_CONFIG_DIR", "");
  try {
    await run(home);
  } finally {
    shutdownHashStore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

describe("issue #121 — silent catches log with context and stay best-effort", () => {
  it("has no empty catch blocks in the five issue sites", () => {
    const pattern = /catch\s*(\([^)]*\))?\s*\{\s*\}/;
    const offenders: string[] = [];
    for (const file of ["src/edit-undo.ts", "src/served-session/session.ts"]) {
      const lines = readFileSync(file, "utf-8").split("\n");
      lines.forEach((line, index) => {
        if (pattern.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("lease grant failure logs once and keeps the serve (best-effort)", async () => {
    await withTempHome(async () => {
      const store = await loadHashStore();
      store.db.exec(
        "CREATE TRIGGER lease_boom BEFORE INSERT ON served_leases " +
          "BEGIN SELECT RAISE(ABORT, 'lease boom'); END;",
      );
      const path = "/lease-121.ts";
      const content = "alpha\nbeta\n";
      const hashes = await materializedLineHashes(content, path);
      const handle = createSessionHandle("sess-lease-121", path, store);
      await expect(
        handle.recordDiff(
          hashes.map((hash, position) => ({ position, hash })),
          { contentHash: snapshotStore.snapshotHashFor(content) },
        ),
      ).resolves.toBeUndefined();
      expect(await handle.load()).toEqual(hashes);
      const leaseLogs = diagnosticMessages(/lease/i);
      expect(leaseLogs).toHaveLength(1);
    });
  });

  it("undo anchor recovery logs and falls back to stored hashes", async () => {
    const original = "alpha\nbeta\ngamma\n";
    await withTempFile("undo-anchor-121.txt", original, async ({ cwd }) => {
      const { ctx, readTool, editTool, getTool } = setupIntegrationTest(cwd);
      const undoTool = getTool("undo_last_edit");
      // Ref: https://github.com/Rianico/pi-better-edit/issues/455 — undo now loads anchors+words in one lookup; the spy targets that seam (same log-and-fallback contract).
      vi.spyOn(snapshotStore, "anchorsAndAnchorWordsForSnapshotHash").mockRejectedValue(
        new Error("anchor lookup boom"),
      );

      const r1 = await readTool.execute(
        "r1",
        { file: "undo-anchor-121.txt" },
        undefined,
        undefined,
        ctx,
      );
      const lines = getText(r1).split("\n");
      const anchor = lines[1]?.split("│")[0] ?? "";
      expect(anchor).toMatch(/^[A-Za-z0-9]{4}$/);
      await editTool.execute(
        "e1",
        {
          file: "undo-anchor-121.txt",
          edits: [{ at: "in-place", anchor_from: anchor, anchor_to: anchor, text: "BETA" }],
        },
        undefined,
        undefined,
        ctx,
      );
      const result = await undoTool.execute(
        "u1",
        { path: "undo-anchor-121.txt" },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError).toBeFalsy();
      expect(await readFile(join(cwd, "undo-anchor-121.txt"), "utf-8")).toBe(original);
      const anchorLogs = diagnosticMessages(/anchor/i);
      expect(anchorLogs.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("undo restore-transaction failure logs and still restores the file", async () => {
    const original = "one\ntwo\nthree\n";
    await withTempFile("undo-restore-121.txt", original, async ({ cwd }) => {
      const { ctx, readTool, editTool, getTool } = setupIntegrationTest(cwd);
      const undoTool = getTool("undo_last_edit");

      const r1 = await readTool.execute(
        "r1",
        { file: "undo-restore-121.txt" },
        undefined,
        undefined,
        ctx,
      );
      const lines = getText(r1).split("\n");
      const anchor = lines[1]?.split("│")[0] ?? "";
      await editTool.execute(
        "e1",
        {
          file: "undo-restore-121.txt",
          edits: [{ at: "in-place", anchor_from: anchor, anchor_to: anchor, text: "TWO" }],
        },
        undefined,
        undefined,
        ctx,
      );

      const store = await loadHashStore();
      store.db.exec(
        "CREATE TRIGGER undo_mirror_boom BEFORE UPDATE OF hashes ON served_session_meta " +
          "BEGIN SELECT RAISE(ABORT, 'undo mirror boom'); END;",
      );
      try {
        const result = await undoTool.execute(
          "u1",
          { path: "undo-restore-121.txt" },
          undefined,
          undefined,
          ctx,
        );
        expect(result.isError).toBeFalsy();
        expect(await readFile(join(cwd, "undo-restore-121.txt"), "utf-8")).toBe(original);
        expect(getText(result)).toContain("Store synchronization deferred");
        const restoreLogs = diagnosticMessages(/undo restore transaction/i);
        expect(restoreLogs.length).toBeGreaterThanOrEqual(1);
      } finally {
        store.db.exec("DROP TRIGGER IF EXISTS undo_mirror_boom");
      }
    });
  });

  it("served-spans observer failure logs once and keeps the fan-out (best-effort)", async () => {
    await withTempHome(async () => {
      const seen: string[] = [];
      addServedSpanObserver(() => {
        seen.push("boom");
        throw new Error("observer exploded");
      });
      addServedSpanObserver(() => seen.push("after"));
      try {
        notifyServedSpans({
          filePath: "/tmp/served-spans-454.ts",
          spans: [{ startLine: 1, lineCount: 1 }],
          source: "read",
        });
      } finally {
        clearServedSpanObserversForTests();
      }
      expect(seen).toEqual(["boom", "after"]);
      expect(diagnosticMessages(/observer threw during served-span notification/i)).toHaveLength(1);
    });
  });
});
