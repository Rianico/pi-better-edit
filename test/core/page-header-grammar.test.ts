import { describe, expect, it } from "vitest";
import { formatPageHeader, formatSectionHeader } from "../../src/file-content/served-header.js";
import { setupReadTest, withTempFile } from "../support/fixtures";

/**
 * The page header is the only page chrome (spec §4.4), and this table IS the contract:
 * one bracket grammar for every seam, so a change here is a change to what the model
 * reads.
 * Ref: docs/spec/content-addressed-line-identity-mvcc.md
 */
describe("page chrome grammar (spec §4.4)", () => {
  it("names a whole file by its count", () => {
    expect(formatPageHeader({ file: "src/app.ts", totalLines: 40 })).toBe(
      "[src/app.ts (40 lines)]",
    );
  });

  it("names a window by its compact range plus the file's total", () => {
    expect(
      formatPageHeader({
        file: "src/app.ts",
        totalLines: 40,
        shownRange: { startLine: 1, endLine: 5 },
      }),
    ).toBe("[src/app.ts (L1-5 of 40)]");
  });

  it("collapses a one-line window to a point", () => {
    expect(
      formatPageHeader({
        file: "src/app.ts",
        totalLines: 40,
        shownRange: { startLine: 52, endLine: 52 },
      }),
    ).toBe("[src/app.ts (L52 of 40)]");
  });

  it("drops a range that covers the whole file, because the count already states it", () => {
    expect(
      formatPageHeader({
        file: "src/app.ts",
        totalLines: 40,
        shownRange: { startLine: 1, endLine: 40 },
      }),
    ).toBe("[src/app.ts (40 lines)]");
  });

  it("marks verbatim and outline as leading mode markers", () => {
    expect(
      formatPageHeader({
        file: "notes.md",
        totalLines: 40,
        shownRange: { startLine: 1, endLine: 5 },
        mode: "verbatim",
      }),
    ).toBe("[notes.md (verbatim, L1-5 of 40)]");
    expect(formatPageHeader({ file: "notes.md", totalLines: 40, mode: "verbatim" })).toBe(
      "[notes.md (verbatim, 40 lines)]",
    );
    expect(formatPageHeader({ file: "src/app.ts", totalLines: 40, mode: "outline" })).toBe(
      "[src/app.ts (outline, 40 lines)]",
    );
  });

  it("says where a byte-cut page stopped", () => {
    expect(
      formatPageHeader({
        file: "src/app.ts",
        totalLines: 40,
        shownRange: { startLine: 1, endLine: 5 },
        stoppedAtBytes: 50 * 1024,
      }),
    ).toBe("[src/app.ts (L1-5 of 40; stopped at 50.0KB)]");
  });

  it("moves a seam label inside the bracket", () => {
    expect(
      formatPageHeader({
        label: "Auto-read",
        file: "src/big.txt",
        totalLines: 2500,
        shownRange: { startLine: 1, endLine: 2000 },
      }),
    ).toBe("[Auto-read: src/big.txt (L1-2000 of 2500)]");
    expect(formatPageHeader({ label: "Auto-read", file: "src/big.txt", totalLines: 1500 })).toBe(
      "[Auto-read: src/big.txt (1500 lines)]",
    );
    expect(formatPageHeader({ label: "Bash view", file: "src/app.ts", totalLines: 40 })).toBe(
      "[Bash view: src/app.ts (40 lines)]",
    );
  });

  it("appends a finished clause inside the bracket", () => {
    expect(
      formatPageHeader({
        file: "app.py",
        totalLines: 2698,
        shownRange: { startLine: 250, endLine: 264 },
        clause: "; in function parse_args (L230-290)",
      }),
    ).toBe("[app.py (L250-264 of 2698; in function parse_args (L230-290))]");
  });

  it("appends a starts-in clause inside the bracket", () => {
    expect(
      formatPageHeader({
        file: "src/app.ts",
        totalLines: 240,
        shownRange: { startLine: 10, endLine: 25 },
        clause: "; starts in class Foo > method bar (L8-40)",
      }),
    ).toBe("[src/app.ts (L10-25 of 240; starts in class Foo > method bar (L8-40))]");
  });

  it("names a multi-window section by its compact range", () => {
    expect(formatSectionHeader(2, 3)).toBe("[L2-3]");
    expect(formatSectionHeader(2, 2)).toBe("[L2]");
    expect(formatSectionHeader(2, 3, 50 * 1024)).toBe("[L2-3 · stopped at 50.0KB]");
    expect(formatSectionHeader(2, 3, undefined, "; in function f (L1-5)")).toBe(
      "[L2-3 · in function f (L1-5)]",
    );
    expect(formatSectionHeader(52, 52, undefined, "; in function isRecord (L52-54)")).toBe(
      "[L52 · in function isRecord (L52-54)]",
    );
    expect(
      formatSectionHeader(10, 25, undefined, "; starts in class Foo > method bar (L8-40)"),
    ).toBe("[L10-25 · starts in class Foo > method bar (L8-40)]");
  });
});

describe("the read tool's page header", () => {
  it("reports the byte stop on a page the byte budget cut", async () => {
    const content = Array.from(
      { length: 800 },
      (_, i) => `${String(i).padStart(4, "0")}${"x".repeat(96)}`,
    ).join("\n");
    await withTempFile("big.ts", content, async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const result = await readTool.execute("r1", { file: "big.ts" }, undefined, undefined, ctx);
      const text = result.content?.[0]?.text ?? "";
      expect(text.startsWith("[big.ts (L1-")).toBe(true);
      expect(text.split("\n")[0]).toMatch(/^\[big\.ts \(L1-\d+ of 800; stopped at 50\.0KB\)\]$/);
      expect(text).not.toContain("Use windows");
    });
  });

  it("names a verbatim page's mode and range", async () => {
    const content = Array.from({ length: 4 }, (_, i) => `b${i}`).join("\n");
    await withTempFile("notes.md", content, async ({ cwd }) => {
      const { readTool, ctx } = setupReadTest(cwd);
      const result = await readTool.execute(
        "r1",
        { file: "notes.md", mode: "verbatim", windows: [{ offset: 2, limit: 2 }] },
        undefined,
        undefined,
        ctx,
      );
      expect(result.content?.[0]?.text).toBe("[notes.md (verbatim, L2-3 of 4)]\nb1\nb2");
    });
  });
});
