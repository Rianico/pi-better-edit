/**
 * #454 stat-hit window decode: a windowed warm read scans raw `0x0a` bytes to
 * verify the snapshot line count and UTF-8-decodes ONLY the requested window,
 * falling back fail-closed to the full decode on any mismatch (ADR-0043).
 * Decode-only-window is observable: invalid bytes OUTSIDE the window never
 * decode (no error flag, synthetic normalized text holds no off-window lines),
 * while the served window lines keep their committed anchors.
 */
import { describe, expect, it } from "vitest";
import { realpath, writeFile } from "node:fs/promises";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures";
import { loadHashStore } from "../../src/hash-store";
import { clearServedSpanObserversForTests } from "../../src/served-spans.js";
import { fmtReadPreview, prepareFile } from "../../src/file-content/index.js";
import { decodeRawWindows, scanRawLineBytes } from "../../src/file-content/detection.js";

describe("decodeRawWindows (#454 unit)", () => {
  it("decodes only requested ranges and maps line texts at true positions", () => {
    const raw = Buffer.from("alpha\nbravo\ncharlie\ndelta\n", "utf-8");
    const decoded = decodeRawWindows(raw, [{ start: 1, end: 3 }]);
    expect(decoded.splitCount).toBe(4);
    expect(decoded.lfCount).toBe(4);
    expect(decoded.crCount).toBe(0);
    expect(decoded.lineTexts.get(2)).toBe("bravo");
    expect(decoded.lineTexts.get(3)).toBe("charlie");
    expect(decoded.lineTexts.has(1)).toBe(false);
    expect(decoded.syntheticText).toBe("\nbravo\ncharlie\n");
    expect(decoded.hadUtf8DecodeErrors).toBe(false);
  });

  it("flags decode errors only inside decoded windows", () => {
    const raw = Buffer.concat([
      Buffer.from("alpha\n", "utf-8"),
      Buffer.from([0xff, 0xfe, 0x0a]),
      Buffer.from("charlie\n", "utf-8"),
    ]);
    const outside = decodeRawWindows(raw, [{ start: 0, end: 1 }]);
    expect(outside.hadUtf8DecodeErrors).toBe(false);
    const inside = decodeRawWindows(raw, [{ start: 1, end: 2 }]);
    expect(inside.hadUtf8DecodeErrors).toBe(true);
    expect(scanRawLineBytes(raw)).toEqual({
      lfCount: 3,
      crCount: 0,
      splitCount: 3,
      hasBom: false,
    });
  });
});

describe("fmtReadPreview lineCount threading (#454)", () => {
  it("uses the threaded count instead of walking the text", async () => {
    const preview = await fmtReadPreview("a\nb\n", { offset: 99, lineCount: 5 }, []);
    expect(preview.lineTotals).toEqual({ visible: 5, split: 5 });
    expect(preview.text).toContain("(5 lines total)");
  });
});

describe("stat-hit window decode (#454 integration)", () => {
  it("decodes only the window on a stat-hit warm read", async () => {
    await withTempFile("stat-window.txt", "placeholder\n", async ({ cwd, path }) => {
      const bytes = Buffer.concat([
        Buffer.from("alpha\n", "utf-8"),
        Buffer.from([0xff, 0xfe, 0x0a]),
        Buffer.from("charlie\n", "utf-8"),
      ]);
      await writeFile(path, bytes);
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r0", { file: "stat-window.txt" }, undefined, undefined, ctx);

      const store = await loadHashStore();
      // Ref: docs/.archive_adrs/0043-unchanged-file-adopts-on-stat-identity.md — no observer registered, the window-only gate's precondition.
      clearServedSpanObserversForTests();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 1,
        limit: 1,
      });
      expect(prepared.windowDecodedOnly).toBe(true);
      expect(prepared.statAdoption).toBeDefined();
      expect(prepared.hadUtf8DecodeErrors).toBe(false);
      expect(prepared.lineTotals.split).toBe(3);
      expect(prepared.fileHashes).toHaveLength(1);
      expect(prepared.served).toHaveLength(1);
      expect(prepared.preview).toContain("alpha");
      expect(prepared.preview).not.toContain("charlie");
      expect(prepared.normalized).not.toContain("charlie");
      expect(prepared.windowLineTexts?.get(1)).toBe("alpha");
    });
  });

  it("falls back to full decode when the raw line count disagrees with the snapshot", async () => {
    await withTempFile(
      "stat-window-mismatch.txt",
      "alpha\nbravo\ncharlie\ndelta\n",
      async ({ cwd, path }) => {
        const { ctx, readTool } = setupIntegrationTest(cwd);
        const first = await readTool.execute(
          "r0",
          { file: "stat-window-mismatch.txt" },
          undefined,
          undefined,
          ctx,
        );
        const canonicalPath = await realpath(path);
        const store = await loadHashStore();
        store.db
          .prepare("UPDATE file_snapshots SET line_count = line_count + 2 WHERE path = ?")
          .run(canonicalPath);

        const prepared = await prepareFile(path, cwd, {
          store,
          noPersist: true,
          render: "served",
          offset: 1,
          limit: 2,
        });
        expect(getText(first)).toContain("alpha");
        expect(prepared.windowDecodedOnly).toBeUndefined();
        expect(prepared.statAdoption).toBeUndefined();
        expect(prepared.normalized).toContain("charlie");
        expect(prepared.preview).toContain("alpha");
        expect(prepared.preview).toContain("bravo");
        expect(prepared.served).toHaveLength(2);
      },
    );
  });
});
