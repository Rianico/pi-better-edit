import { beforeAll, describe, expect, it } from "vitest";
import { contentOnlyHashes } from "../../src/hashline/anchor-allocator.js";
import { initHasher } from "../../src/hashline/hasher.js";

beforeAll(async () => {
  await initHasher();
});

describe("anchor derivation stability (#384)", () => {
  it("derives the same anchors regardless of how much was allocated before", () => {
    const content = Array.from({ length: 50_000 }, (_, i) => `line${i}`).join("\n");
    const fresh = contentOnlyHashes(content);
    contentOnlyHashes(Array.from({ length: 300_000 }, (_, i) => `other${i}`).join("\n"));
    expect(contentOnlyHashes(content)).toEqual(fresh);
  }, 120_000);
});
