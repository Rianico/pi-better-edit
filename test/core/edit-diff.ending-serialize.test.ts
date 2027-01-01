import { describe, expect, it } from "vitest";
import { knownLineEnding, serializeWithEnding } from "../../src/edit-diff.js";

/**
 * The one ending-validation + `bom + restoreEndings(...)` serialization helper shared by
 * undo (`edit-undo.ts`) and cut repair (`cut-repair.ts`): a stored ending outside the three
 * known terminators reads as absent (`undefined`), never as a guess.
 */
describe("knownLineEnding / serializeWithEnding", () => {
  it("narrows each known terminator and rejects everything else", () => {
    expect(knownLineEnding("\n")).toBe("\n");
    expect(knownLineEnding("\r\n")).toBe("\r\n");
    expect(knownLineEnding("\r")).toBe("\r");
    expect(knownLineEnding("\r\r\n")).toBeUndefined();
    expect(knownLineEnding("")).toBeUndefined();
    expect(knownLineEnding(null)).toBeUndefined();
    expect(knownLineEnding(undefined)).toBeUndefined();
  });

  it("serializes bom + restored endings, and refuses an unknown ending", () => {
    expect(serializeWithEnding("a\nb\n", "\uFEFF", "\r\n")).toBe("\uFEFFa\r\nb\r\n");
    expect(serializeWithEnding("a\nb\n", "", "\n")).toBe("a\nb\n");
    expect(serializeWithEnding("a\nb\n", "", "\r")).toBe("a\rb\r");
    expect(serializeWithEnding("a\nb\n", "\uFEFF", "bogus")).toBeUndefined();
    expect(serializeWithEnding("a\nb\n", "", null)).toBeUndefined();
    expect(serializeWithEnding("a\nb\n", "", undefined)).toBeUndefined();
  });
});
