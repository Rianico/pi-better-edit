/**
 * Fused canon/raw digests (#452): `lineDigestsU32`/`fillLineDigests` and
 * `LineTable.digests()` must be bit-exact with the unfused
 * `canonDigestU32`/`rawDigestU32` pair (canon cross-checked against
 * `canonByFrozenRegex`) over the frozen whitespace class, interior runs,
 * empty/all-whitespace lines, and non-ASCII lines. `LineTable.digests()`
 * fills only the missing cache when one side is already present and keeps
 * `canonHashes()` lazy for drift-only callers.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { initHasher, xxh32 } from "../../src/hashline/hasher.js";
import {
  canonByFrozenRegex,
  canonDigestU32,
  fillLineDigests,
  lineDigestsU32,
  rawDigestU32,
} from "../../src/hashline/hash-identity.js";
import { LineTable } from "../../src/hashline/line-table.js";

beforeAll(async () => {
  await initHasher();
});

const CANON_CODE_POINTS = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
  0x3000, 0x200e, 0x200f, 0xfeff,
];

function corpus(): string[] {
  const lines: string[] = ["", "x", "alpha beta", "  indented line  ", "no trim needed here"];
  for (const cp of CANON_CODE_POINTS) {
    const ch = String.fromCodePoint(cp);
    lines.push(
      ch,
      `${ch}${ch}`,
      `${ch}body${ch}`,
      `${ch}${ch}body text${ch}${ch}`,
      `a${ch}b`,
      `a${ch}${ch}  b`,
    );
  }
  lines.push(
    " \t ",
    "\u00a0\u2003\u3000",
    'const s = "a b";',
    'const s = "a\u00a0b";',
    "héllo wörld",
    "日本語のテキストです",
    "emoji 😀 line 🎉",
    "\u3000ideographic space lead",
    "trailing ideographic\u3000",
    "a".repeat(64),
    `  ${"b".repeat(40)}  `,
    "lone surrogate a\ud800b",
  );
  return lines;
}

describe("fused canon/raw digests", () => {
  it("lineDigestsU32 matches the unfused pair and the frozen-regex canon", () => {
    for (const line of corpus()) {
      const fused = lineDigestsU32(line);
      expect(fused.canonHash, JSON.stringify(line)).toBe(canonDigestU32(line));
      expect(fused.rawHash, JSON.stringify(line)).toBe(rawDigestU32(line));
      expect(fused.canonHash, JSON.stringify(line)).toBe(xxh32(canonByFrozenRegex(line)));
    }
  });

  it("reuses the raw digest when canon leaves the line untouched", () => {
    for (const line of corpus()) {
      const { canonHash, rawHash } = lineDigestsU32(line);
      if (canonByFrozenRegex(line) === line) expect(canonHash).toBe(rawHash);
    }
  });

  it("fillLineDigests matches per-line unfused digests and rejects short outputs", () => {
    const lines = corpus();
    const canonOut = new Uint32Array(lines.length);
    const rawOut = new Uint32Array(lines.length);
    fillLineDigests(lines, canonOut, rawOut);
    expect([...canonOut]).toEqual(lines.map((line) => canonDigestU32(line)));
    expect([...rawOut]).toEqual(lines.map((line) => rawDigestU32(line)));
    expect(() => fillLineDigests(lines, new Uint32Array(lines.length - 1), rawOut)).toThrow();
    expect(() => fillLineDigests(lines, canonOut, new Uint32Array(0))).toThrow();
    expect(() => fillLineDigests([], new Uint32Array(0), new Uint32Array(0))).not.toThrow();
  });

  it("LineTable.digests fills both caches in one pass when neither is cached", () => {
    const lines = corpus();
    const anchors = lines.map((_, i) => `A${String(i).padStart(3, "0")}`);
    const table = LineTable.fromLines({
      content: lines.join("\n"),
      lines,
      anchors,
      lineIds: lines.map((_, i) => i + 1),
    });
    const { canonHashes, rawHashes } = table.digests();
    expect([...canonHashes]).toEqual(lines.map((line) => canonDigestU32(line)));
    expect([...rawHashes]).toEqual(lines.map((line) => rawDigestU32(line)));
    expect(table.canonHashes()).toEqual(canonHashes);
    expect(table.rawHashes()).toEqual(rawHashes);
    expect(table.digests()).toEqual({ canonHashes, rawHashes });
  });

  it("LineTable.digests keeps a cached side and fills only the missing one", () => {
    const lines = corpus();
    const anchors = lines.map((_, i) => `B${String(i).padStart(3, "0")}`);
    const presetCanon = Uint32Array.from(lines, (line) => canonDigestU32(line));
    const canonOnly = LineTable.fromLines({
      content: lines.join("\n"),
      lines,
      anchors,
      canonHashes: presetCanon,
    });
    const fromCanon = canonOnly.digests();
    expect(fromCanon.canonHashes).toEqual(presetCanon);
    expect([...fromCanon.rawHashes]).toEqual(lines.map((line) => rawDigestU32(line)));
    expect(canonOnly.rawHashes()).toEqual(fromCanon.rawHashes);

    const presetRaw = Uint32Array.from(lines, (line) => rawDigestU32(line));
    const rawOnly = LineTable.fromLines({
      content: lines.join("\n"),
      lines,
      anchors,
      rawHashes: presetRaw,
    });
    const fromRaw = rawOnly.digests();
    expect(fromRaw.rawHashes).toEqual(presetRaw);
    expect([...fromRaw.canonHashes]).toEqual(lines.map((line) => canonDigestU32(line)));
    expect(rawOnly.canonHashes()).toEqual(fromRaw.canonHashes);
  });

  it("canonHashes stays lazy and correct without touching raw digests", () => {
    const lines = ["  alpha  ", "beta", "\u3000gamma\u3000"];
    const table = LineTable.fromLines({
      content: lines.join("\n"),
      lines,
      anchors: ["Ca00", "Ca01", "Ca02"],
    });
    table.lines[1] = "beta mutated";
    const liveLines = [...lines];
    liveLines[1] = "beta mutated";
    const canon = table.canonHashes();
    expect([...canon]).toEqual(liveLines.map((line) => canonDigestU32(line)));
    expect(table.canonHashes()).toEqual(canon);
    table.lines[0] = "  alpha mutated  ";
    liveLines[0] = "  alpha mutated  ";
    const raw = table.rawHashes();
    expect([...raw]).toEqual(liveLines.map((line) => rawDigestU32(line)));
    expect(table.rawHashes()).toEqual(raw);
    const both = table.digests();
    expect(both.canonHashes).toEqual(canon);
    expect(both.rawHashes).toEqual(raw);
  });
});
