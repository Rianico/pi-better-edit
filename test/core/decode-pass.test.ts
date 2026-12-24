import { describe, expect, it } from "vitest";
import { decodeTextPass, decodeTextPassCounts } from "../../src/file-content/decode.js";
import { countLineEndings, detectEnding, stripBOM, toLF } from "../../src/edit-diff.js";
import { splitLines, visLines } from "../../src/utils.js";

function expectParity(raw: string): void {
  const decoded = decodeTextPass(raw);
  const { bom, text } = stripBOM(raw);
  const normalized = toLF(text);
  const label = JSON.stringify(raw);
  expect(decoded.bom, label).toBe(bom);
  expect(decoded.normalized, label).toBe(normalized);
  expect(decoded.endingCounts, label).toEqual(countLineEndings(text));
  expect(decoded.originalEnding, label).toBe(detectEnding(text));
  expect(decoded.lines, label).toEqual(splitLines(normalized));
  expect(decoded.lines.length, label).toBe(splitLines(normalized).length);
}

describe("single-pass decode parity", () => {
  it("matches the separate helpers for LF, CRLF, mixed, empty and BOM inputs", () => {
    const pieces = ["", "a", "b", "\n", "\r", "\r\n", "\uFEFF", "é"];
    for (const first of pieces) {
      expectParity(first);
      for (const second of pieces) {
        expectParity(first + second);
        for (const third of pieces) {
          expectParity(first + second + third);
        }
      }
    }
  });

  it("matches for multi-line fixtures with every terminator kind", () => {
    const fixtures = [
      "",
      "\n",
      "\n\n",
      "\r",
      "\r\r",
      "\r\n",
      "\r\n\r\n",
      "\uFEFF",
      "\uFEFF\n",
      "\uFEFFa\r\nb\nc\rd",
      "a\nb\nc\n",
      "a\r\nb\r\nc\r\n",
      "a\rb\rc\r",
      "a\r\nb\nc\rd\r\ne",
      "a\n\r\nb",
      "a\r\r\nb",
      "a\r\n\rb",
      "one\rtwo\nthree",
      "no newline",
    ];
    for (const fixture of fixtures) expectParity(fixture);
  });

  it("count-only twin matches the full pass without materializing lines", () => {
    const fixtures = [
      "",
      "\n",
      "\r",
      "\r\n",
      "\uFEFF",
      "a\nb\nc\n",
      "a\r\nb\r\nc\r\n",
      "a\rb\rc",
      "a\r\nb\nc\rd\r\ne",
      "no newline",
    ];
    for (const raw of fixtures) {
      const full = decodeTextPass(raw);
      const counts = decodeTextPassCounts(raw);
      expect(counts.bom).toBe(full.bom);
      expect(counts.normalized).toBe(full.normalized);
      expect(counts.endingCounts).toEqual(full.endingCounts);
      expect(counts.originalEnding).toBe(full.originalEnding);
      expect(counts.lineCount).toBe(full.lines.length);
    }
  });

  it("produces visible and split line counts identical to the walk", () => {
    for (const raw of ["", "\n", "\r", "\uFEFF", "a\nb", "a\nb\n", "a\r\nb\r\nc"]) {
      const decoded = decodeTextPass(raw);
      expect(visLines(decoded.normalized).length).toBe(
        decoded.normalized === "" ? 0 : decoded.lines.length,
      );
    }
  });
});
