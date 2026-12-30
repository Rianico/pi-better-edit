/**
 * LineTable construction and identity-carry invariants: public factories own copies of caller arrays,
 * withIdentity keeps the blocked seed and (when anchors are unchanged) the used-anchor state and
 * caches, and splice allocates fresh anchors away from every used or blocked spelling.
 */
import { describe, expect, it } from "vitest";
import { ALPHA } from "../../src/hashline/alphabet.js";
import {
  HASH_PROBE_STRIDE,
  canonicalAnchorPath,
  fileBaseIndex,
} from "../../src/hashline/anchor-allocator.js";
import { xxh32 } from "../../src/hashline/hasher.js";
import { LineTable } from "../../src/hashline/line-table.js";

const PATH = "/abs/test/line-table.ts";
const HASH_SPACE = ALPHA.length ** 4;

function anchorAt(index: number): string {
  const base = ALPHA.length;
  let rest = index;
  const chars: string[] = [];
  for (let position = 0; position < 4; position++) {
    chars.push(ALPHA[rest % base]!);
    rest = Math.floor(rest / base);
  }
  return chars.reverse().join("");
}

function freshLineAbove(pathSeed: number, floor: number): { line: string; baseIndex: number } {
  for (let attempt = 0; attempt < 200; attempt++) {
    const line = `fresh-line-${attempt}`;
    const baseIndex = fileBaseIndex(line, pathSeed);
    if (baseIndex > floor && baseIndex + HASH_PROBE_STRIDE < HASH_SPACE) {
      return { line, baseIndex };
    }
  }
  throw new Error("failed to find a fresh line with a high base index");
}

describe("LineTable public construction", () => {
  it("copies lines, anchors and lineIds passed to fromLines and fromContent", () => {
    const lines = ["alpha", "beta"];
    const anchors = [anchorAt(500), anchorAt(501)];
    const lineIds = [1, 2];
    const fromLines = LineTable.fromLines({
      content: "alpha\nbeta\n",
      lines,
      anchors,
      lineIds,
      blockedHashes: new Set([anchorAt(600)]),
    });
    lines[0] = "MUTATED";
    lines.push("extra");
    anchors[0] = anchorAt(700);
    anchors.push(anchorAt(701));
    lineIds[0] = 99;
    lineIds.push(3);
    expect(fromLines.lines).toEqual(["alpha", "beta"]);
    expect(fromLines.anchors).toEqual([anchorAt(500), anchorAt(501)]);
    expect(fromLines.lineIds).toEqual([1, 2]);

    const contentAnchors = [anchorAt(510), anchorAt(511)];
    const contentIds = [3, 4];
    const fromContent = LineTable.fromContent(
      "alpha\nbeta\n",
      contentAnchors,
      contentIds,
      new Set([anchorAt(610)]),
    );
    contentAnchors[0] = anchorAt(710);
    contentIds[0] = 88;
    expect(fromContent.anchors).toEqual([anchorAt(510), anchorAt(511)]);
    expect(fromContent.lineIds).toEqual([3, 4]);

    const identityAnchors = [anchorAt(520), anchorAt(521)];
    const identityIds = [5, 6];
    const withIdentity = fromContent.withIdentity(identityAnchors, identityIds);
    identityAnchors[0] = anchorAt(720);
    identityIds[0] = 77;
    expect(withIdentity.anchors).toEqual([anchorAt(520), anchorAt(521)]);
    expect(withIdentity.lineIds).toEqual([5, 6]);
  });

  it("preserves the blocked seed when withIdentity changes anchors", () => {
    const pathSeed = xxh32(canonicalAnchorPath(PATH));
    const { line, baseIndex } = freshLineAbove(pathSeed, 3_000_000);
    const blocked = anchorAt(baseIndex);
    const existing = anchorAt(500);
    const replacement = anchorAt(600);
    const table = LineTable.fromContent("keep\n", [existing], [7], new Set([blocked]));
    const carried = table.withIdentity([replacement], [7]);
    const next = carried.splice({
      content: `${line}\nkeep\n`,
      spans: [{ startLine: 1, endLine: 0, lines: [line] }],
      pathSeed,
    });
    expect(next.anchors[0]).not.toBe(blocked);
    expect(next.anchors[0]).toBe(anchorAt(baseIndex + HASH_PROBE_STRIDE));
  });

  it("preserves used-anchor state across withIdentity when anchors are unchanged", () => {
    const pathSeed = xxh32(canonicalAnchorPath(PATH));
    const { line, baseIndex } = freshLineAbove(pathSeed, 3_000_000);
    const removed = anchorAt(baseIndex);
    const existing = anchorAt(500);
    const table = LineTable.fromContent("keep\n", [existing], [7]);
    const marked = table.splice({
      content: "keep\n",
      spans: [],
      pathSeed,
      removedHashes: [removed],
    });
    const carried = marked.withIdentity([existing], [7]);
    const next = carried.splice({
      content: `${line}\nkeep\n`,
      spans: [{ startLine: 1, endLine: 0, lines: [line] }],
      pathSeed,
    });
    expect(next.anchors[0]).not.toBe(removed);
    expect(next.anchors[0]).toBe(anchorAt(baseIndex + HASH_PROBE_STRIDE));
  });

  it("carries cached snapshot hash, canon digests, raw digests and line starts across withIdentity", () => {
    const anchors = [anchorAt(500), anchorAt(501)];
    const table = LineTable.fromContent("alpha\nbeta\n", anchors, [1, 2]);
    const snapshotHash = table.snapshotHash();
    const canon = table.canonHashes();
    const raw = table.rawHashes();
    const starts = table.lineStarts();
    const identity = table.withIdentity(anchors, [1, 2]);
    expect(identity.snapshotHash()).toBe(snapshotHash);
    expect(identity.canonHashes()).toEqual(canon);
    expect(identity.rawHashes()).toEqual(raw);
    expect(identity.lineStarts()).toBe(starts);
  });
});
