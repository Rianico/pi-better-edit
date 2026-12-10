import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../src/domain-errors.js";
import type { HashStore } from "../../src/hash-store.js";
import type { LeaseIdentityView, LeaseSpanSource } from "../../src/hashline/resolve.js";
import type { ForeignServedView } from "../../src/mutation-engine/edit-source.js";
import type { NormalizedEditItem } from "../../src/payload-contract.js";
import { withTempDir } from "../support/fixtures.js";

const mocked = vi.hoisted(() => ({ loads: 0, view: undefined as unknown }));

vi.mock("../../src/mutation-engine/edit-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/mutation-engine/edit-source.js")>();
  return {
    ...actual,
    loadForeignServedView: vi.fn(async () => {
      mocked.loads += 1;
      return mocked.view as ForeignServedView;
    }),
  };
});

const { materializeForeignReferences } =
  await import("../../src/mutation-engine/foreign-prepass.js");

const CWD_STORE = {} as HashStore;

function referenceItem(
  refFile: string,
  payloadMode: "copy" | "cut",
  spanMode: "copy" | "cut",
  anchorFrom: string,
  anchorTo: string,
): NormalizedEditItem {
  return {
    target: { anchor_from: anchorFrom, anchor_to: anchorTo },
    at: "in-place",
    payload: {
      kind: "reference",
      mode: payloadMode,
      span: { anchor_from: anchorFrom, anchor_to: anchorTo, file: refFile, mode: spanMode },
    },
  };
}

function literalItem(anchorFrom: string, anchorTo: string): NormalizedEditItem {
  return {
    target: { anchor_from: anchorFrom, anchor_to: anchorTo },
    at: "in-place",
    payload: { kind: "literal", text: "untouched" },
  };
}

function foreignView(absolutePath: string, lines: string[]): ForeignServedView {
  const anchors = lines.map((_, index) => `aa${index}${index}`);
  const snapshotHash = "1:1:fixture";
  const leases = new Map<string, LeaseIdentityView>();
  anchors.forEach((anchor, index) => {
    leases.set(anchor, {
      lineId: index + 1,
      canonHash: "",
      servedSnapshotHash: snapshotHash,
      servedLineNumber: index + 1,
      retiredAt: null,
    });
  });
  const source: LeaseSpanSource = {
    currentSnapshotHash: snapshotHash,
    leaseFor: (anchor) => leases.get(anchor),
    rebasedLineOf: (lineId) => (lineId >= 1 && lineId <= anchors.length ? lineId : undefined),
  };
  return {
    absolutePath,
    normalized: `${lines.join("\n")}\n`,
    fileLines: lines,
    fileHashes: anchors,
    served: anchors,
    source,
  };
}

function sourceWithoutLeases(view: ForeignServedView): LeaseSpanSource {
  return {
    currentSnapshotHash: view.source.currentSnapshotHash,
    leaseFor: () => undefined,
    rebasedLineOf: () => undefined,
  };
}

describe("foreign pre-pass stage (CAND-15)", () => {
  beforeEach(() => {
    mocked.loads = 0;
    mocked.view = undefined;
  });

  it("reads each resolved foreign path once per batch, however it is spelled", async () => {
    await withTempDir("foreign-prepass-memo-", async (cwd) => {
      await writeFile(join(cwd, "target.txt"), "x\n", "utf-8");
      await writeFile(join(cwd, "src.txt"), "one\ntwo\n", "utf-8");
      mocked.view = foreignView(join(cwd, "src.txt"), ["one", "two"]);

      const result = await materializeForeignReferences(
        [
          referenceItem("./src.txt", "copy", "copy", "aa00", "aa11"),
          referenceItem("src.txt", "copy", "copy", "aa00", "aa11"),
        ],
        { cwd, file: "target.txt", store: CWD_STORE, sessionKey: "fixture-session" },
      );

      expect(mocked.loads).toBe(1);
      expect(result.items).toHaveLength(2);
      expect(result.failures).toEqual([]);
      expect(result.items[0]).toMatchObject({ payload: { kind: "literal", text: "one\ntwo" } });
    });
  });

  it("records a failed item as a null hole at its own index and still materializes the rest", async () => {
    await withTempDir("foreign-prepass-hole-", async (cwd) => {
      await writeFile(join(cwd, "target.txt"), "x\n", "utf-8");
      await writeFile(join(cwd, "src.txt"), "one\ntwo\n", "utf-8");
      const view = foreignView(join(cwd, "src.txt"), ["one", "two"]);
      mocked.view = { ...view, source: sourceWithoutLeases(view) };
      const literal = literalItem("aa00", "aa00");

      const result = await materializeForeignReferences(
        [referenceItem("src.txt", "copy", "copy", "aa00", "aa00"), literal],
        { cwd, file: "target.txt", store: CWD_STORE, sessionKey: "fixture-session" },
      );

      expect(result.items[0]).toBeNull();
      expect(result.failures[0]?.index).toBe(0);
      expect(result.failures[0]?.error).toBeInstanceOf(DomainError);
      expect(result.items[1]).toBe(literal);
    });
  });

  it("refuses a payload whose mode disagrees with its span mode", async () => {
    await withTempDir("foreign-prepass-mode-", async (cwd) => {
      await writeFile(join(cwd, "target.txt"), "x\n", "utf-8");
      await writeFile(join(cwd, "src.txt"), "one\ntwo\n", "utf-8");
      mocked.view = foreignView(join(cwd, "src.txt"), ["one", "two"]);

      const result = await materializeForeignReferences(
        [referenceItem("src.txt", "copy", "cut", "aa00", "aa11")],
        { cwd, file: "target.txt", store: CWD_STORE, sessionKey: "fixture-session" },
      );

      expect(result.items[0]).toBeNull();
      const failure = result.failures[0]!;
      expect(failure.index).toBe(0);
      expect((failure.error as DomainError).code).toBe("E_INTERNAL_INVARIANT");
      expect(failure.error.message).toContain(
        'The "text_ref" payload is inconsistent: its "mode" disagrees with the mode carried by the span it names. Nothing was written.',
      );
    });
  });
});
