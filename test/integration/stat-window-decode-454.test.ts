/**
 * #454 stat-hit window decode: a windowed warm read scans raw `0x0a` bytes to
 * verify the snapshot line count and UTF-8-decodes ONLY the requested window,
 * falling back fail-closed to the full decode on any mismatch (ADR-0043).
 * Round-1 (#454 review): the full-file decode is lazy (fast path never calls
 * it), UTF-8 validity is file-level (off-window invalid bytes still flag),
 * and the synthetic text is an exact splitCount-sized emitter.
 */
import { describe, expect, it, vi } from "vitest";
import { realpath, writeFile } from "node:fs/promises";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures";
import { loadHashStore } from "../../src/hash-store";
import {
  addServedSpanObserver,
  clearServedSpanObserversForTests,
  type ServedSpanNotification,
} from "../../src/served-spans.js";
import { attachIOBridgeAdapter } from "../../src/integrations/pi-lens/io-bridge-adapter.js";
import { SNIFF_BYTES } from "../../src/constants.js";
import { fmtReadPreview, prepareFile } from "../../src/file-content/index.js";
import {
  decodeRawWindows,
  decodeUtf8RawBytes,
  loadFileKindAndText,
  scanRawLineBytes,
} from "../../src/file-content/detection.js";
import { walkLines } from "../../src/file-content/line-walker.js";

vi.mock("../../src/file-content/detection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/file-content/detection.js")>();
  return {
    ...actual,
    decodeUtf8RawBytes: vi.fn(actual.decodeUtf8RawBytes),
    loadFileKindAndText: vi.fn(actual.loadFileKindAndText),
  };
});
const decodeSpy = vi.mocked(decodeUtf8RawBytes);
const loadSpy = vi.mocked(loadFileKindAndText);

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
    expect(decoded.syntheticText).toBe("\nbravo\ncharlie\n\n");
    expect(walkLines(decoded.syntheticText).total).toBe(decoded.splitCount);
    expect(decoded.hadUtf8DecodeErrors).toBe(false);
  });

  it("rawOnly scan aborts E_LARGE_FILE by line count", async () => {
    await withTempFile("many-lines-454.txt", "a\nb\nc\nd\ne\n", async ({ path }) => {
      await expect(loadFileKindAndText(path, { rawOnly: true, maxLines: 2 })).rejects.toThrow(
        /\[E_LARGE_FILE\]/,
      );
    });
  });
  it("flags decode errors at file level, inside or outside the window", () => {
    const raw = Buffer.concat([
      Buffer.from("alpha\n", "utf-8"),
      Buffer.from([0xff, 0xfe, 0x0a]),
      Buffer.from("charlie\n", "utf-8"),
    ]);
    const outside = decodeRawWindows(raw, [{ start: 0, end: 1 }]);
    expect(outside.hadUtf8DecodeErrors).toBe(true);
    const inside = decodeRawWindows(raw, [{ start: 1, end: 2 }]);
    expect(inside.hadUtf8DecodeErrors).toBe(true);
    expect(scanRawLineBytes(raw)).toEqual({
      lfCount: 3,
      crCount: 0,
      splitCount: 3,
      hasBom: false,
      hadUtf8DecodeErrors: true,
    });
  });

  it("synthetic emitter preserves terminators: lone newline, trailing blank, disjoint, pre-EOF end", () => {
    const lone = decodeRawWindows(Buffer.from("\n"), [{ start: 0, end: 1 }]);
    expect(lone.splitCount).toBe(1);
    expect(lone.syntheticText).toBe("\n");
    expect(walkLines(lone.syntheticText).total).toBe(1);
    expect(lone.lineTexts.get(1)).toBe("");

    const trailing = decodeRawWindows(Buffer.from("a\n\n"), [{ start: 1, end: 2 }]);
    expect(trailing.splitCount).toBe(2);
    expect(trailing.syntheticText).toBe("\n\n");
    expect(walkLines(trailing.syntheticText).total).toBe(2);
    expect(walkLines(trailing.syntheticText, [{ start: 1, end: 2 }]).ranges).toEqual([[""]]);
    expect(trailing.lineTexts.get(2)).toBe("");

    const disjoint = decodeRawWindows(Buffer.from("l1\nl2\nl3\nl4\nl5\nl6\n"), [
      { start: 0, end: 1 },
      { start: 4, end: 5 },
    ]);
    expect(disjoint.syntheticText).toBe("l1\n\n\n\nl5\n\n");
    expect(walkLines(disjoint.syntheticText).total).toBe(6);
    expect(walkLines(disjoint.syntheticText, [{ start: 4, end: 5 }]).ranges).toEqual([["l5"]]);
    expect(disjoint.lineTexts.get(5)).toBe("l5");

    const preEof = decodeRawWindows(Buffer.from("a\nb\nc\nd\n"), [{ start: 1, end: 2 }]);
    expect(preEof.syntheticText).toBe("\nb\n\n\n");
    expect(walkLines(preEof.syntheticText).total).toBe(4);
    expect(walkLines(preEof.syntheticText).total).toBe(4);
  });

  it("appends the synthetic terminator for a no-trailing-LF pre-EOF window", () => {
    const decoded = decodeRawWindows(Buffer.from("a\nb\nc"), [{ start: 0, end: 1 }]);
    expect(decoded.splitCount).toBe(3);
    expect(decoded.syntheticText).toBe("a\n\n\n");
    expect(walkLines(decoded.syntheticText).total).toBe(3);
    expect(decoded.lineTexts.get(1)).toBe("a");
  });
});

describe("UTF-8 DFA verdict (#454 round-1)", () => {
  it("rejects truncated sequences the decoded-length proxy missed", () => {
    expect(decodeUtf8RawBytes(Buffer.from([0xf0, 0x90, 0x80])).hadUtf8DecodeErrors).toBe(true);
    expect(decodeUtf8RawBytes(Buffer.from([0xf0, 0x90, 0x80, 0x41])).hadUtf8DecodeErrors).toBe(
      true,
    );
    expect(decodeUtf8RawBytes(Buffer.from([0xc3])).hadUtf8DecodeErrors).toBe(true);
    expect(decodeUtf8RawBytes(Buffer.from([0xff])).hadUtf8DecodeErrors).toBe(true);
    expect(decodeUtf8RawBytes(Buffer.from([0xc0, 0x80])).hadUtf8DecodeErrors).toBe(true);
    expect(decodeUtf8RawBytes(Buffer.from([0xed, 0xa0, 0x80])).hadUtf8DecodeErrors).toBe(true);
    expect(decodeUtf8RawBytes(Buffer.from([0xe0, 0x9f, 0x80])).hadUtf8DecodeErrors).toBe(true);
    expect(decodeUtf8RawBytes(Buffer.from([0xf4, 0x90, 0x80, 0x80])).hadUtf8DecodeErrors).toBe(
      true,
    );
    expect(decodeUtf8RawBytes(Buffer.from([0xe0, 0xa0, 0x80])).hadUtf8DecodeErrors).toBe(false);
    expect(decodeUtf8RawBytes(Buffer.from([0xf4, 0x8f, 0xbf, 0xbf])).hadUtf8DecodeErrors).toBe(
      false,
    );
  });

  it("accepts valid multibyte text, including a literal U+FFFD", () => {
    const valid = Buffer.from("café € 😀 �\n", "utf-8");
    expect(decodeUtf8RawBytes(valid).hadUtf8DecodeErrors).toBe(false);
    expect(decodeUtf8RawBytes(valid).text).toBe("café € 😀 �\n");
  });

  it("flags a truncated sequence through the streaming load path", async () => {
    await withTempFile("truncated-utf8.bin", "placeholder\n", async ({ path }) => {
      await writeFile(path, Buffer.from([0xf0, 0x90, 0x80]));
      const file = await loadFileKindAndText(path);
      expect(file.kind).toBe("text");
      if (file.kind === "text") expect(file.hadUtf8DecodeErrors).toBe(true);
    });
  });

  it("validates a multibyte sequence split across the sniff/stream chunk boundary", async () => {
    await withTempFile("chunk-boundary.bin", "placeholder\n", async ({ path }) => {
      const euro = Buffer.from("\u20ac", "utf-8");
      await writeFile(
        path,
        Buffer.concat([
          Buffer.alloc(SNIFF_BYTES - 1, 0x61),
          euro,
          Buffer.from("\nsecond\n", "utf-8"),
        ]),
      );
      const file = await loadFileKindAndText(path);
      expect(file.kind).toBe("text");
      if (file.kind === "text") {
        expect(file.hadUtf8DecodeErrors).toBeUndefined();
        expect(file.text).toContain("\u20ac");
      }
    });
    await withTempFile("stream-boundary.bin", "placeholder\n", async ({ path }) => {
      const streamBytes = 256 * 1024;
      const pad = SNIFF_BYTES + streamBytes - 1;
      await writeFile(
        path,
        Buffer.concat([
          Buffer.alloc(pad, 0x62),
          Buffer.from("\u20ac", "utf-8"),
          Buffer.from("\n", "utf-8"),
        ]),
      );
      const file = await loadFileKindAndText(path);
      expect(file.kind).toBe("text");
      if (file.kind === "text") {
        expect(file.hadUtf8DecodeErrors).toBeUndefined();
        expect(file.text).toContain("\u20ac");
      }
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
  it("decodes only the window on a stat-hit warm read, without the lazy full decode", async () => {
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
      decodeSpy.mockClear();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 1,
        limit: 1,
      });
      expect(prepared.windowDecodedOnly).toBe(true);
      expect(prepared.statAdoption).toBeDefined();
      expect(prepared.hadUtf8DecodeErrors).toBe(true);
      expect(prepared.preview).toContain("Non-UTF-8 bytes shown as U+FFFD");
      expect(decodeSpy).not.toHaveBeenCalled();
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

        decodeSpy.mockClear();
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
        expect(decodeSpy).toHaveBeenCalledTimes(1);
        expect(prepared.normalized).toContain("charlie");
        expect(prepared.preview).toContain("alpha");
        expect(prepared.preview).toContain("bravo");
        expect(prepared.served).toHaveLength(2);
      },
    );
  });

  it("serves a no-trailing-LF stat-hit window before EOF", async () => {
    await withTempFile(
      "stat-window-no-trailing-lf.txt",
      "alpha\nbravo\ncharlie",
      async ({ cwd, path }) => {
        const { ctx, readTool } = setupIntegrationTest(cwd);
        await readTool.execute(
          "r0",
          { file: "stat-window-no-trailing-lf.txt" },
          undefined,
          undefined,
          ctx,
        );
        const store = await loadHashStore();
        clearServedSpanObserversForTests();
        decodeSpy.mockClear();
        const prepared = await prepareFile(path, cwd, {
          store,
          noPersist: true,
          render: "served",
          offset: 1,
          limit: 1,
        });
        expect(prepared.windowDecodedOnly).toBe(true);
        expect(prepared.lineTotals.split).toBe(3);
        expect(prepared.preview).toContain("alpha");
        expect(decodeSpy).not.toHaveBeenCalled();
      },
    );
  });

  it("window-decodes above the 1MiB retention ceiling from captured spans in one read", async () => {
    await withTempFile("stat-window-large.txt", "placeholder\n", async ({ cwd, path }) => {
      const lineCount = 40_000;
      const lines = Array.from(
        { length: lineCount },
        (_, i) => `line-${String(i).padStart(6, "0")}-xxxxxxxxxxxxxxxxxxxx`,
      );
      const content = lines.join("\n") + "\n";
      expect(Buffer.byteLength(content)).toBeGreaterThan(1024 * 1024);
      await writeFile(path, content);
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r0", { file: "stat-window-large.txt" }, undefined, undefined, ctx);
      const store = await loadHashStore();
      clearServedSpanObserversForTests();
      decodeSpy.mockClear();
      loadSpy.mockClear();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 2,
        limit: 2,
      });
      expect(prepared.windowDecodedOnly).toBe(true);
      expect(prepared.statAdoption).toBeDefined();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(decodeSpy).not.toHaveBeenCalled();
      expect(prepared.lineTotals.split).toBe(lineCount);
      expect(prepared.preview).toContain("line-000001");
      expect(prepared.preview).toContain("line-000002");
      expect(prepared.preview).not.toContain("line-000003");
      expect(prepared.windowLineTexts?.get(2)).toBe(lines[1]);
      expect(prepared.windowLineTexts?.get(3)).toBe(lines[2]);
    });
  });

  it("falls back to full decode for CRLF and BOM stat-hit windows", async () => {
    await withTempFile(
      "stat-window-crlf.txt",
      "alpha\r\nbravo\r\ncharlie\r\n",
      async ({ cwd, path }) => {
        const { ctx, readTool } = setupIntegrationTest(cwd);
        await readTool.execute("r0", { file: "stat-window-crlf.txt" }, undefined, undefined, ctx);
        const store = await loadHashStore();
        clearServedSpanObserversForTests();
        const prepared = await prepareFile(path, cwd, {
          store,
          noPersist: true,
          render: "served",
          offset: 1,
          limit: 1,
        });
        expect(prepared.windowDecodedOnly).toBeUndefined();
        expect(prepared.endingCounts?.crlf).toBe(3);
        expect(prepared.preview).toContain("alpha");
        expect(prepared.normalized).toContain("alpha\nbravo");
      },
    );
    await withTempFile("stat-window-bom.txt", "placeholder\n", async ({ cwd, path }) => {
      await writeFile(
        path,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("alpha\nbravo\n")]),
      );
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r0", { file: "stat-window-bom.txt" }, undefined, undefined, ctx);
      const store = await loadHashStore();
      clearServedSpanObserversForTests();
      const prepared = await prepareFile(path, cwd, {
        store,
        noPersist: true,
        render: "served",
        offset: 1,
        limit: 1,
      });
      expect(prepared.windowDecodedOnly).toBeUndefined();
      expect(prepared.normalized.startsWith("\ufeff")).toBe(false);
      expect(prepared.preview).toContain("alpha");
    });
  });

  it("runs the fast path with the real IO-bridge observer attached: slices delivered, no full decode (#454)", async () => {
    await withTempFile(
      "stat-window-observer.txt",
      "alpha\nbravo\ncharlie\ndelta\n",
      async ({ cwd, path }) => {
        const { ctx, readTool } = setupIntegrationTest(cwd);
        await readTool.execute(
          "r0",
          { file: "stat-window-observer.txt" },
          undefined,
          undefined,
          ctx,
        );
        const entries: Array<Record<string, unknown>> = [];
        const bridgeKey = Symbol.for("pi-lens:io-bridge");
        const bridgeHost = globalThis as Record<symbol, unknown>;
        const previousBridge = bridgeHost[bridgeKey];
        bridgeHost[bridgeKey] = {
          version: 2,
          record: (entry: unknown): unknown => {
            entries.push(entry as Record<string, unknown>);
            return { read: { accepted: true }, mutate: { accepted: true } };
          },
        };
        const detachBridge = attachIOBridgeAdapter({ getCwd: () => cwd });
        const notifications: ServedSpanNotification[] = [];
        const detachCapture = addServedSpanObserver((n) => notifications.push(n), {
          contentInterest: "slices",
        });
        let detachFull: (() => void) | undefined;
        try {
          const store = await loadHashStore();
          decodeSpy.mockClear();
          loadSpy.mockClear();
          const prepared = await prepareFile(path, cwd, {
            store,
            noPersist: true,
            render: "served",
            offset: 1,
            limit: 2,
          });
          expect(prepared.windowDecodedOnly).toBe(true);
          expect(decodeSpy).not.toHaveBeenCalled();
          expect(loadSpy).toHaveBeenCalledTimes(1);
          notifications.length = 0;
          entries.length = 0;
          decodeSpy.mockClear();
          await readTool.execute(
            "r1",
            { file: "stat-window-observer.txt", windows: [{ offset: 1, limit: 2 }] },
            undefined,
            undefined,
            ctx,
          );
          expect(decodeSpy).not.toHaveBeenCalled();
          const sliced = notifications.find((n) => n.spanTexts !== undefined);
          expect(sliced?.content).toBeUndefined();
          expect(sliced?.spanTexts).toEqual(["alpha\nbravo"]);
          const readEntry = entries.find(
            (e) => (e.read as Record<string, unknown> | undefined)?.content !== undefined,
          );
          const bridgeRead = readEntry?.read as Record<string, unknown> | undefined;
          expect(bridgeRead?.content).toContain("alpha");
          expect(bridgeRead?.content).toContain("bravo");
          detachCapture();
          notifications.length = 0;
          entries.length = 0;
          decodeSpy.mockClear();
          detachFull = addServedSpanObserver((n) => notifications.push(n));
          await readTool.execute(
            "r2",
            { file: "stat-window-observer.txt", windows: [{ offset: 1, limit: 2 }] },
            undefined,
            undefined,
            ctx,
          );
          const withContent = notifications.find((n) => n.content !== undefined);
          expect(withContent?.content).toBe("alpha\nbravo\ncharlie\ndelta\n");
        } finally {
          detachCapture();
          detachFull?.();
          detachBridge();
          if (previousBridge === undefined) delete bridgeHost[bridgeKey];
          else bridgeHost[bridgeKey] = previousBridge;
          clearServedSpanObserversForTests();
        }
      },
    );
  });
});
