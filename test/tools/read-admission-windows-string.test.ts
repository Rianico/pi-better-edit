import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import { admitReadRequest, normalizeReadPayload } from "../../src/file-content/admission";
import { readToolSchema } from "../../src/read";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures";

const validator = Compile(readToolSchema);

/** Twelve addressable lines, so a two-line window is visibly narrower than the whole page. */
const TWELVE = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";

function rowsOf(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => /^[A-Za-z0-9]{4}│/.test(line))
    .map((line) => line.split("│")[1]!);
}

/**
 * The seam owns the contract sentence (#272). A malformed `windows` is refused by admission before the
 * host validator runs: the union would report the outline variant's missing `mode`, and the model
 * would never learn the window shapes. Both the registered tool path and the direct admission path
 * speak this sentence, so the pin names the seam's contract and the payload envelope — never the
 * host validator's phrasing, which no assertion here depends on.
 */
const WINDOWS_CONTRACT =
  '"windows" must be an array of windows: [{ offset, limit }] or [{ around_anchor, radius }]. A JSON string is not an array.';

describe("read admission — JSON-stringified windows (#271)", () => {
  it("parses a stringified offset-window array before schema validation", () => {
    const prepared = normalizeReadPayload({
      file: "a.ts",
      windows: '[{"offset": 2, "limit": 2}]',
    });
    expect(prepared.windows).toEqual([{ offset: 2, limit: 2 }]);
    expect(validator.Check(prepared)).toBe(true);
    expect(admitReadRequest(prepared).windows).toEqual([{ kind: "offset", offset: 2, limit: 2 }]);
  });

  it("parses a stringified around_anchor window before schema validation", () => {
    const prepared = normalizeReadPayload({
      file: "a.ts",
      windows: '[{"around_anchor": "ulQm", "radius": 10}]',
    });
    expect(prepared.windows).toEqual([{ around_anchor: "ulQm", radius: 10 }]);
    expect(validator.Check(prepared)).toBe(true);
    expect(admitReadRequest(prepared).windows).toEqual([
      { kind: "anchor", anchor: "ulQm", radius: 10 },
    ]);
  });

  it("leaves a JSON value that is not an array to the contract refusal", () => {
    const prepared = normalizeReadPayload({ file: "a.ts", windows: '{"offset": 1}' });
    expect(typeof prepared.windows).toBe("string");
    expect(validator.Check(prepared)).toBe(false);
    expect(() => admitReadRequest(prepared)).toThrow(WINDOWS_CONTRACT);
  });

  it("leaves unparseable text to the contract refusal", () => {
    const prepared = normalizeReadPayload({ file: "a.ts", windows: "[{oops" });
    expect(typeof prepared.windows).toBe("string");
    expect(validator.Check(prepared)).toBe(false);
    expect(() => admitReadRequest(prepared)).toThrow(WINDOWS_CONTRACT);
  });

  it("reads the windowed rows a stringified payload names, not the whole file", async () => {
    await withTempFile("a.ts", TWELVE, async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const text = getText(
        await readTool.execute(
          "r1",
          { file: "a.ts", windows: '[{"offset": 2, "limit": 2}]' },
          undefined,
          undefined,
          ctx,
        ),
      );
      expect(text).toContain("(L2-3 of 12)");
      expect(rowsOf(text)).toEqual(["line 2", "line 3"]);
    });
  });
});

describe("read admission — mode and file schema hygiene (#432)", () => {
  it("refuses a null mode with E_BAD_PAYLOAD instead of an internal invariant", () => {
    expect(() => admitReadRequest({ file: "a.ts", mode: null })).toThrow(/\[E_BAD_PAYLOAD\]/);
    expect(() => admitReadRequest({ file: "a.ts", mode: null })).toThrow(
      'Read request field "mode" must be "served", "verbatim", or "outline".',
    );
  });

  it("refuses an empty file at the read schema", () => {
    expect(validator.Check({ file: "" })).toBe(false);
    expect(validator.Check({ file: "a.ts" })).toBe(true);
  });
});

describe("read admission — a non-array windows names the contract (#272)", () => {
  it("refuses a non-array windows on the registered tool path with the contract sentence", async () => {
    await withTempFile("a.ts", TWELVE, async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const failure = await readTool
        .execute("r1", { file: "a.ts", windows: '{"offset": 1}' }, undefined, undefined, ctx)
        .then(
          () => undefined,
          (error: Error) => error,
        );
      expect(failure?.message).toContain(WINDOWS_CONTRACT);
      expect(failure?.message).toContain("The read payload is not valid");
    });
  });

  it("throws the contract sentence from prepareArguments before the union validator runs", () => {
    const { readTool } = setupIntegrationTest("/tmp");
    expect(() => readTool.prepareArguments!({ file: "a.ts", windows: "[{oops" })).toThrow(
      WINDOWS_CONTRACT,
    );
    expect(() => readTool.prepareArguments!({ file: "a.ts", windows: { offset: 1 } })).toThrow(
      WINDOWS_CONTRACT,
    );
  });

  it("names the contract in a direct admitReadRequest refusal", () => {
    expect(() => admitReadRequest({ file: "a.ts", windows: "[{oops" })).toThrow(WINDOWS_CONTRACT);
    expect(() => admitReadRequest({ file: "a.ts", windows: '{"offset": 1}' })).toThrow(
      WINDOWS_CONTRACT,
    );
  });
});

describe("read admission — DEFAULT_WINDOW_LIMIT and around_anchor diagnostics", () => {
  it("defaults omitted limit on an offset window to 100", () => {
    expect(admitReadRequest({ file: "a.ts", windows: [{ offset: 1 }] }).windows).toEqual([
      { kind: "offset", offset: 1, limit: 100 },
    ]);
  });

  it("names the 4-char anchor contract when around_anchor receives a symbol name", () => {
    expect(() =>
      admitReadRequest({ file: "a.ts", windows: [{ around_anchor: "myFunc" }] }),
    ).toThrow(/4-character anchor from HASH│content \(e\.g\. "a1b2"\), not a symbol name\./);
  });
});
