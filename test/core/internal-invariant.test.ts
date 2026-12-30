import { describe, expect, it } from "vitest";

import { DomainError, ERROR_REGISTRY, withPayloadSubject } from "../../src/domain-errors.js";
import { toCwd } from "../../src/paths.js";
import { readBytes, resolveTarget, writeAtomic } from "../../src/fs-write.js";
import { canonicalAnchorPath } from "../../src/hashline/anchor-allocator.js";
import { genDiff } from "../../src/edit-diff.js";
import { computeDrift } from "../../src/drift.js";
import { assertReq, normReq, type NormalizedEditRequest } from "../../src/payload-contract.js";

describe("E_INTERNAL_INVARIANT rendering (#93)", () => {
  it("declares no served options in the registry", () => {
    expect(ERROR_REGISTRY.E_INTERNAL_INVARIANT.options).toBeUndefined();
  });

  it("renders facts only", () => {
    const rendered = new DomainError("E_INTERNAL_INVARIANT", {
      message: "Path contains null byte",
    }).message;
    expect(rendered).toBe(
      "[MODEL] [E_INTERNAL_INVARIANT] An internal invariant failed: Path contains null byte",
    );
    expect(rendered).not.toContain("Options:");
  });

  it("keeps the subject arm for a producer that knows its tool", () => {
    const rendered = new DomainError("E_INTERNAL_INVARIANT", {
      message: "Path contains null byte",
      subject: "read",
    }).message;
    expect(rendered).toBe(
      "[MODEL] [E_INTERNAL_INVARIANT] The read invariant failed: Path contains null byte",
    );
    expect(rendered).not.toContain("Options:");
  });

  it("re-wraps with the subject like E_BAD_PAYLOAD", () => {
    const error = new DomainError("E_INTERNAL_INVARIANT", {
      message: "Path contains null byte",
    });
    const stamped = withPayloadSubject(error, "read") as DomainError<"E_INTERNAL_INVARIANT">;
    expect(stamped).not.toBe(error);
    expect(stamped.payload).toEqual({ message: "Path contains null byte", subject: "read" });
    expect(stamped.message).toBe(
      "[MODEL] [E_INTERNAL_INVARIANT] The read invariant failed: Path contains null byte",
    );
  });
});

describe("E_INTERNAL_INVARIANT guards (#93)", () => {
  it("toCwd refuses a null byte", () => {
    expect(() => toCwd("a\0b", "/x")).toThrow(/\[E_INTERNAL_INVARIANT\]/);
    expect(() => toCwd("a\0b", "/x")).toThrow(/null byte/);
  });

  it("fs-write refuses a null byte before touching the filesystem", async () => {
    await expect(resolveTarget("a\0b")).rejects.toThrow(/\[E_INTERNAL_INVARIANT\]/);
    await expect(readBytes("a\0b")).rejects.toThrow(/\[E_INTERNAL_INVARIANT\]/);
    await expect(writeAtomic("a\0b", "x")).rejects.toThrow(/\[E_INTERNAL_INVARIANT\]/);
  });

  it("canonicalAnchorPath requires an absolute path", () => {
    expect(() => canonicalAnchorPath("relative/path")).toThrow(/\[E_INTERNAL_INVARIANT\]/);
  });

  it("genDiff refuses a call with neither hashes nor a path", () => {
    expect(() => genDiff("a\n", "b\n")).toThrow(/\[E_INTERNAL_INVARIANT\]/);
  });

  it("computeDrift refuses a call with neither range nor intervals", () => {
    expect(() =>
      computeDrift({ served: [], resultHashes: [], resultLines: [], reported: new Set<string>() }),
    ).toThrow(/\[E_INTERNAL_INVARIANT\]/);
  });

  it("assertReq refuses a normalized foreign reference carrying a stray nested span.mode", () => {
    const normalized = normReq({
      file: "sample.txt",
      edits: [
        {
          anchor_from: "a1B",
          anchor_to: "c2D",
          at: "in-place",
          text_ref: { anchor_from: "x", anchor_to: "y", file: "other.txt", mode: "copy" },
        },
      ],
    }) as NormalizedEditRequest;
    const payload = normalized.edits[0]!.payload;
    if (payload.kind !== "reference") throw new Error("expected a reference payload");
    for (const nestedMode of ["copy", "cut"] as const) {
      (payload.span as unknown as Record<string, unknown>).mode = nestedMode;
      expect(
        () => assertReq(normalized),
        `span.mode ${nestedMode} must be unrepresentable and refused, not carried into the engine`,
      ).toThrow(/E_BAD_PAYLOAD/);
    }
  });
});
