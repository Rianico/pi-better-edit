/**
 * The hash-space boundary (#389): the last usable bit still allocates, the next allocation refuses in
 * constant time instead of sweeping 14,776,336 bits, and one owner keeps the bitset and its count in
 * step. Proved through the private seam because the public full-size success would materialize 14.7M
 * anchors; the allocator reached here is the same `assignHash` the public paths call per line.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { ALPHA } from "../../src/hashline/alphabet.js";
import {
  DIGIT_ANCHOR_RE,
  HASH_LEN,
  HASH_SPACE,
  HASH_SPACE_EXHAUSTED_PAYLOAD,
  HashIdentity,
  USABLE_HASH_SPACE,
  contentOnlyHashes,
} from "../../src/hashline/hash-identity.js";
import { initHasher } from "../../src/hashline/hasher.js";
import { DomainError } from "../../src/domain-errors.js";

beforeAll(async () => {
  await initHasher();
});

interface Used {
  bits: Uint32Array;
  count: number;
}

const WORDS = Math.ceil(HASH_SPACE / 32);

// SAFETY: the cast exposes the private per-line allocator the public paths call, the only way to reach the last usable bit without 14.7M anchors.
const allocator = new HashIdentity() as unknown as {
  assignHash(used: Used, baseIdx: number, hint: { value: number }): string;
  nextZeroBit(used: Used, start: number): number;
};

function spellingOf(idx: number): string {
  const base = ALPHA.length;
  let out = "";
  let m = idx;
  for (let j = 0; j < HASH_LEN; j++) {
    out = ALPHA[m % base]! + out;
    m = Math.floor(m / base);
  }
  return out;
}

function occupiedExcept(freeIndex: number): Used {
  const bits = new Uint32Array(WORDS).fill(0xff_ff_ff_ff);
  bits[freeIndex >>> 5]! &= ~(1 << (freeIndex & 31));
  return { bits, count: HASH_SPACE - 1 };
}

function stripComments(code: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  let blanking = false;
  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1] ?? "";
    if (quote !== null) {
      if (blanking) out += ch === "\n" ? "\n" : " ";
      else out += ch;
      if (ch === "\\") {
        out += blanking ? " " : next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        blanking = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      blanking = ch === "`";
      out += blanking ? '"' : ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const end = code.indexOf("\n", i + 2);
      i = end === -1 ? code.length : end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

describe("hash-space boundary (#389)", () => {
  it("allocates the last usable bit, then refuses the next allocation", () => {
    const free = HASH_SPACE - 1;
    const used = occupiedExcept(free);

    expect(allocator.assignHash(used, free, { value: 0 })).toBe(spellingOf(free));
    expect(used.count).toBe(HASH_SPACE);

    let thrown: unknown;
    try {
      allocator.assignHash(used, 0, { value: 0 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DomainError);
    expect((thrown as DomainError).code).toBe("E_LARGE_FILE");
    expect((thrown as DomainError).payload).toEqual(HASH_SPACE_EXHAUSTED_PAYLOAD);
    expect((thrown as DomainError).message).toContain(`${USABLE_HASH_SPACE}-line limit`);
  });

  it("answers a full space without probing a single bit", () => {
    let reads = 0;
    const bits = new Proxy({} as Record<number, number>, {
      get() {
        reads++;
        return 0;
      },
    });
    // SAFETY: the stand-in answers only the word index `getBit` reads, so it needs no typed-array internals.
    const used = { bits: bits as unknown as Uint32Array, count: HASH_SPACE };
    expect(() => allocator.nextZeroBit(used, 0)).toThrow("E_LARGE_FILE");
    expect(reads).toBe(0);
  });

  it("seeds occupancy at one factory, three cold dense sites plus one sparse site, and writes bits in one place", () => {
    const source = stripComments(readFileSync("src/hashline/hash-identity.ts", "utf-8"));
    expect(source.match(/\.set\(RESERVED_BITS\)/g)).toHaveLength(1);
    expect(source.match(/const used = newDenseUsedBits\(/g)).toHaveLength(3);
    expect(source.match(/const used = newUsedBits\(/g)).toHaveLength(1);
    expect(source.match(/\|= 1 << \(idx & 31\)/g)).toHaveLength(1);
    expect(source.match(/\.bits\[[^\]]*\] \|=/g) ?? []).toHaveLength(0);
  });
});

describe("duplicate-heavy stride order (#389)", () => {
  it("pins the 3,000-identical-line collision sequence, ends and whole", () => {
    const hashes = contentOnlyHashes(Array.from({ length: 3_000 }, () => "same").join("\n"));

    expect(hashes).toHaveLength(3_000);
    expect(new Set(hashes).size).toBe(3_000);
    expect(hashes.slice(0, 8)).toEqual([
      "AJCu",
      "AKDv",
      "ALEw",
      "AMFx",
      "ANGy",
      "AOHz",
      "API0",
      "AQJ1",
    ]);
    expect(hashes.slice(-8)).toEqual([
      "xMFA",
      "xNGB",
      "xOHC",
      "xPID",
      "xQJE",
      "xRKF",
      "xSLG",
      "xTMH",
    ]);
    expect(createHash("sha256").update(hashes.join("\n")).digest("hex")).toBe(
      "3b530f3a92918eaf66a10029ae08415db4659d238a6586c5fdb3d466d73162dd",
    );
    for (const hash of hashes) expect(DIGIT_ANCHOR_RE.test(hash)).toBe(false);
  });
});
