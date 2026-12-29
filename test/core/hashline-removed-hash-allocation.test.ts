import { describe, expect, it, beforeAll } from "vitest";
import { ALPHA } from "../../src/hashline/alphabet.js";
import {
  canonicalAnchorPath,
  fileBaseIndex,
  removedHashesMayShiftAllocation,
} from "../../src/hashline/anchor-allocator.js";
import { hashesFor } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { xxh32 } from "../../src/hashline/hasher.js";

const PATH = "/tmp/pbe-removed-hash-allocation-test.ts";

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

beforeAll(async () => {
  await initHasher();
});

async function oldHashesFor(content: string): Promise<string[]> {
  return hashesFor(content, { path: PATH, persist: false });
}

async function verifyChoice(
  oldContent: string,
  oldHashes: string[],
  newContent: string,
  removedHashes: ReadonlySet<string>,
): Promise<{ working: string[]; authoritative: string[]; mayShift: boolean }> {
  const prior = {
    content: oldContent,
    hashes: oldHashes,
    removedHashes: removedHashes as Set<string>,
  };
  const working = await hashesFor(newContent, {
    path: PATH,
    prior,
    persist: false,
  });
  const authoritative = await hashesFor(newContent, {
    path: PATH,
    prior,
    persist: false,
    blockedHashes: removedHashes,
  });
  const mayShift = removedHashesMayShiftAllocation(
    oldContent,
    oldHashes,
    newContent,
    removedHashes,
  );
  const chosen = mayShift ? authoritative : working;
  expect(chosen).toEqual(authoritative);
  if (!mayShift) expect(working).toEqual(authoritative);
  return { working, authoritative, mayShift };
}

describe("removedHashesMayShiftAllocation", () => {
  it("recomputes the collision case where blocking the edit's removed hash moves a fresh anchor", async () => {
    const pathSeed = xxh32(canonicalAnchorPath(PATH));
    let freshLine = "fresh";
    let freshIndex = fileBaseIndex(freshLine, pathSeed);
    for (let attempt = 0; attempt < 200 && freshIndex < 1_000_000; attempt++) {
      freshLine = `fresh-${attempt}`;
      freshIndex = fileBaseIndex(freshLine, pathSeed);
    }
    expect(freshIndex).toBeGreaterThanOrEqual(1_000_000);
    expect(anchorAt(10)).toHaveLength(4);
    expect(anchorAt(freshIndex)).toHaveLength(4);

    const oldContent = "a\nb\nc\n";
    const oldHashes = [anchorAt(10), anchorAt(freshIndex), anchorAt(20)];
    const newContent = `a\n${freshLine}\nc\n`;
    const removedHashes = new Set([oldHashes[1]!]);

    const result = await verifyChoice(oldContent, oldHashes, newContent, removedHashes);
    expect(result.mayShift).toBe(true);
    expect(result.working).not.toEqual(result.authoritative);
  });

  it("preserves hashes for a duplicate-line removal and a duplicate-line change", async () => {
    const oldContent = "dup\nkeep\ndup\n";
    const oldHashes = await oldHashesFor(oldContent);

    const removedFirstDup = new Set([oldHashes[0]!]);
    const pureDuplicate = await verifyChoice(oldContent, oldHashes, "keep\ndup\n", removedFirstDup);
    expect(pureDuplicate.mayShift).toBe(false);

    const removedLastDup = new Set([oldHashes[2]!]);
    const changedDuplicate = await verifyChoice(
      oldContent,
      oldHashes,
      "dup\nkeep\nNEW\n",
      removedLastDup,
    );
    expect(changedDuplicate.working).toHaveLength(3);
  });

  it("preserves hashes across a cut move and an in-place move replacing a line", async () => {
    const oldContent = "a\nb\nc\nd\ne\n";
    const oldHashes = await oldHashesFor(oldContent);

    await verifyChoice(oldContent, oldHashes, "a\nc\nd\ne\nb\n", new Set([oldHashes[1]!]));
    await verifyChoice(
      oldContent,
      oldHashes,
      "a\nc\nb\ne\n",
      new Set([oldHashes[1]!, oldHashes[3]!]),
    );
  });

  it("skips recompute for a pure delete and keeps the single-pass anchors equal to double-compute", async () => {
    const oldContent = "a\nb\nc\nd\n";
    const oldHashes = await oldHashesFor(oldContent);

    const result = await verifyChoice(oldContent, oldHashes, "a\nc\nd\n", new Set([oldHashes[1]!]));
    expect(result.mayShift).toBe(false);
    expect(result.working).toEqual(result.authoritative);
  });

  it("preserves changed-line anchors whether or not the hint moves", async () => {
    const oldContent = "a\nb\nc\n";
    const oldHashes = await oldHashesFor(oldContent);

    await verifyChoice(oldContent, oldHashes, "a\nX\nc\n", new Set([oldHashes[1]!]));
    await verifyChoice(oldContent, oldHashes, "X\nc\n", new Set([oldHashes[0]!, oldHashes[1]!]));
  });

  it("flags a changed line even when the new line count does not exceed the survivor count", async () => {
    const pathSeed = xxh32(canonicalAnchorPath(PATH));
    let freshLine = "fresh";
    let freshIndex = fileBaseIndex(freshLine, pathSeed);
    for (let attempt = 0; attempt < 200 && freshIndex < 1_000_000; attempt++) {
      freshLine = `fresh-${attempt}`;
      freshIndex = fileBaseIndex(freshLine, pathSeed);
    }
    expect(freshIndex).toBeGreaterThanOrEqual(1_000_000);
    expect(freshIndex + 5_000).toBeLessThan(ALPHA.length ** 4);

    const oldContent = "a\nb\nc\n";
    const oldHashes = [anchorAt(freshIndex + 5_000), anchorAt(10), anchorAt(freshIndex)];
    const newContent = `${freshLine}\nc\n`;
    const removedHashes = new Set([oldHashes[0]!]);

    const result = await verifyChoice(oldContent, oldHashes, newContent, removedHashes);
    expect(result.mayShift).toBe(true);
    expect(result.working).not.toEqual(result.authoritative);
  });
});
