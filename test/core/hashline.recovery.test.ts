import { describe, expect, it } from "vitest";
import { applyEdit } from "../../src/hashline/apply.js";
import { lineHashes } from "../../src/hashline/anchor-allocator.js";
import { resEdit } from "../../src/hashline/resolve.js";
import { useTestHome } from "../support/fixtures";

const home = useTestHome();

describe("applyEdit — recovery scenarios", () => {
  it("autocorrects reversed range (start > end)", async () => {
    const content = "a\nb\nc\nd\ne";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[3]!, anchor_to: hashes[1]!, text: "X" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("a\nX\ne");
    expect(result.warnings?.[0]).toMatch(/\[USER\] \[W_REVERSED_ANCHORS\].*were reversed/);
  });

  it("rejects unknown anchor", async () => {
    const content = "a\nb\nc\nd\ne";
    const hashes = await lineHashes(content, home.testPath);
    expect(() =>
      applyEdit(
        content,
        resEdit({ anchor_from: hashes[0]!, anchor_to: hashes[1]!, text: "X\nY" }),
        undefined,
        ["STALE", "STALE", "STALE", "STALE", "STALE"],
      ),
    ).toThrow(/\[E_UNKNOWN_ANCHOR\]/);
  });

  it("carries no rows when only one anchor of a range is unknown", async () => {
    const content = "a\nb\nc\nd\ne";
    const hashes = await lineHashes(content, home.testPath);
    const staleStart = "ZZZZ";
    let caught: Error | undefined;
    try {
      applyEdit(
        content,
        resEdit({ anchor_from: staleStart, anchor_to: hashes[2]!, text: "X" }),
        undefined,
        undefined,
        { filePath: home.testPath },
      );
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toMatch(/\[E_UNKNOWN_ANCHOR\]/);
    expect((caught as unknown as { servedRows: Array<unknown> }).servedRows).toEqual([]);
  });

  it("carries no rows when only the end is unknown", async () => {
    const content = "a\nb\nc\nd\ne";
    const hashes = await lineHashes(content, home.testPath);
    const staleEnd = "ZZZZ";
    let caught: Error | undefined;
    try {
      applyEdit(
        content,
        resEdit({ anchor_from: hashes[0]!, anchor_to: staleEnd, text: "X" }),
        undefined,
        undefined,
        { filePath: home.testPath },
      );
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toMatch(/\[E_UNKNOWN_ANCHOR\]/);
    expect((caught as unknown as { servedRows: Array<unknown> }).servedRows).toEqual([]);
  });

  it("omits context when both anchors are stale", async () => {
    const content = "a\nb\nc";
    let caught: Error | undefined;
    try {
      applyEdit(
        content,
        resEdit({ anchor_from: "ZZZZ", anchor_to: "YYYY", text: "X" }),
        undefined,
        undefined,
        { filePath: home.testPath },
      );
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toMatch(/\[E_UNKNOWN_ANCHOR\]/);
  });

  it("rejects ambiguous anchor", async () => {
    const content = "a\nb\nc\nd\ne";
    const hashes = await lineHashes(content, home.testPath);
    const forgedHashes = [hashes[0]!, hashes[0]!, hashes[0]!, hashes[0]!, hashes[0]!];
    expect(() =>
      applyEdit(
        content,
        resEdit({ anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "X" }),
        undefined,
        forgedHashes,
      ),
    ).toThrow(/\[E_UNKNOWN_ANCHOR\]/);
  });

  it("rejects unknown fields in edit items", () => {
    const edit = { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "x", extra: true } as any;
    expect(() => resEdit(edit)).toThrow(/unknown or unsupported fields/);
  });

  it("rejects missing text", () => {
    const edit = { anchor_from: "ZZZZ", anchor_to: "ZZZZ" } as any;
    expect(() => resEdit(edit)).toThrow(/requires a "text" field/);
  });

  it("rejects null text", () => {
    const edit = { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: null } as any;
    expect(() => resEdit(edit)).toThrow(/must be a string with \\n line separators, not an array/);
  });

  it("rejects array text", () => {
    const edit = { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: ["hello", "world"] } as any;
    expect(() => resEdit(edit)).toThrow(/must be a string with \\n line separators, not an array/);
  });

  it("accepts string text with line separators", () => {
    const edit = { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "hello\nworld\n" } as any;
    const resolved = resEdit(edit);
    expect(resolved.content_lines).toEqual(["hello", "world", ""]);
  });

  it("rejects malformed hash_bounds", () => {
    const edit = { anchor_from: "not-valid", anchor_to: "not-valid", text: "x" };
    expect(() => resEdit(edit)).toThrow(/The anchor "not-valid" is not valid/);
  });

  it("writes bare hash prefix bytes in content_lines through byte-exact", async () => {
    const content = "a\nb\nc\nd\ne";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({
        anchor_from: hashes[1]!,
        anchor_to: hashes[2]!,
        text: `${hashes[1]!}│b\nX`,
      }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe(`a\n${hashes[1]!}│b\nX\nd\ne`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("writes diff preview marker bytes in content_lines through byte-exact", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({
        anchor_from: hashes[1]!,
        anchor_to: hashes[1]!,
        text: `+${hashes[1]!}│B`,
      }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe(`a\n+${hashes[1]!}│B\nc`);
    expect(result.warnings ?? []).toEqual([]);
  });

  it("warns on unicode escape sequences in content", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "\\uDDDD" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.warnings).toBeDefined();
    expect(result.warnings![0]).toContain("\\uDDDD");
  });

  it("handles tab characters in content_lines", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "\t\treplaced" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("a\nb\n\t\treplaced");
  });

  it("preserves literal tab in content_lines", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "\t\treplaced" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toContain("\t\treplaced");
  });

  it("detects noop when content unchanged", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "b" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.noopEdit).toBeDefined();
  });

  it("detects noop for range", async () => {
    const content = "a\nb\nc\nd";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "b\nc" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.noopEdit).toBeDefined();
  });

  it("handles single-line file", async () => {
    const content = "hello";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "world" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("world");
  });

  it("handles append to last line", async () => {
    const content = "a\nb";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "b\nc" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("a\nb\nc");
  });

  it("handles delete of first line", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("b\nc");
  });

  it("handles delete of last line", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("a\nb");
  });

  it("handles edit of entire file", async () => {
    const content = "a\nb\nc";
    const hashes = await lineHashes(content, home.testPath);
    const result = applyEdit(
      content,
      resEdit({ anchor_from: hashes[0]!, anchor_to: hashes[2]!, text: "x\ny" }),
      undefined,
      undefined,
      { filePath: home.testPath },
    );
    expect(result.content).toBe("x\ny");
  });
});
