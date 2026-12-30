import { describe, expect, it } from "vitest";
import {
  OUTLINE_IGNORED_WINDOWS_WARNING,
  admitReadRequest,
  type AdmittedRequest,
  type RenderMode,
} from "../../src/file-content/admission";
import type { OutlineSymbol } from "../../src/read-expansion/provider-contract";
import {
  needsTextForAnchorWindows,
  noteWanted,
  outlineFoldMarkerWindows,
  outlineFoldRanges,
  planRead,
  type ReadPlan,
  type ReadPlanInput,
} from "../../src/read-plan";

type RawWindow = Record<string, number | string>;

function request(windows?: readonly RawWindow[], mode?: RenderMode): AdmittedRequest {
  return admitReadRequest({
    file: "src/plan.ts",
    ...(windows === undefined ? {} : { windows }),
    ...(mode === undefined ? {} : { mode }),
  });
}

function symbol(line: number): OutlineSymbol {
  const name = `symbol${line}`;
  const level = {
    name,
    kind: "function" as const,
    startLine: line,
    endLine: line,
    exported: false,
  };
  return {
    name,
    kind: "function",
    line,
    startLine: line,
    endLine: line,
    exported: false,
    chain: [level],
  };
}

function planOf(input: ReadPlanInput): ReadPlan {
  return planRead(input);
}

describe("read planning", () => {
  it("served with no windows plans a whole-file page and closes the note gate", () => {
    const plan = planOf({ request: request(), providerAvailable: true });
    expect(plan.windows).toEqual({ windows: undefined, warnings: [], omittedAll: false });
    expect(plan.singlePage).toBeUndefined();
    expect(plan.derivedOutlineWindows).toBe(false);
    expect(plan.noteApplies).toBe(false);
  });

  it("one offset window becomes the single-page prepare input and opens the note gate", () => {
    const req = request([{ offset: 3, limit: 4 }]);
    const plan = planRead({ request: req, providerAvailable: true });
    expect(plan.singlePage).toEqual({ offset: 3, limit: 4 });
    expect(plan.noteApplies).toBe(true);
    expect(planRead({ request: req, providerAvailable: false }).noteApplies).toBe(false);
  });

  it("two offset windows keep single-page absent", () => {
    const plan = planRead({
      request: request([
        { offset: 1, limit: 2 },
        { offset: 5, limit: 1 },
      ]),
      providerAvailable: true,
    });
    expect(plan.singlePage).toBeUndefined();
    expect(plan.windows.windows).toEqual([
      { offset: 1, limit: 2 },
      { offset: 5, limit: 1 },
    ]);
    expect(plan.noteApplies).toBe(true);
  });

  it("an unresolved anchor window is omitted with its warning", () => {
    const plan = planRead({
      request: request([{ around_anchor: "a1b2", radius: 2 }]),
      providerAvailable: true,
    });
    expect(plan.windows.windows).toEqual([]);
    expect(plan.windows.warnings).toHaveLength(1);
    expect(plan.windows.omittedAll).toBe(true);
    expect(plan.singlePage).toBeUndefined();
    expect(plan.noteApplies).toBe(false);
  });

  it("verbatim plans the same windows as served", () => {
    const windows = [{ offset: 2, limit: 3 }];
    const served = planRead({ request: request(windows, "served"), providerAvailable: true });
    const verbatim = planRead({
      request: request(windows, "verbatim"),
      providerAvailable: true,
    });
    expect(verbatim.mode).toBe("verbatim");
    expect(verbatim.windows).toEqual(served.windows);
    expect(verbatim.singlePage).toEqual(served.singlePage);
    expect(verbatim.noteApplies).toBe(served.noteApplies);
    expect(verbatim.noteApplies).toBe(true);
  });

  it("outline derives deduped sorted point windows", () => {
    const plan = planRead({
      request: request(undefined, "outline"),
      outlineSymbols: [symbol(9), symbol(2), symbol(9), symbol(0), symbol(2.5)],
      providerAvailable: true,
    });
    expect(plan.outlineWindows).toEqual([
      { offset: 2, limit: 1 },
      { offset: 9, limit: 1 },
    ]);
    expect(plan.windows.windows).toEqual([
      { offset: 2, limit: 1 },
      { offset: 9, limit: 1 },
    ]);
    expect(plan.windows.warnings).toEqual([]);
    expect(plan.derivedOutlineWindows).toBe(true);
    expect(plan.noteApplies).toBe(true);
  });

  it("outline with exactly one symbol still hands prepareFile a single page", () => {
    const plan = planRead({
      request: request(undefined, "outline"),
      outlineSymbols: [symbol(4)],
      providerAvailable: true,
    });
    expect(plan.singlePage).toEqual({ offset: 4, limit: 1 });
    expect(plan.windows.windows).toEqual([{ offset: 4, limit: 1 }]);
    expect(plan.derivedOutlineWindows).toBe(true);
  });

  it("outline ignores caller windows and names it once", () => {
    const plan = planRead({
      request: request([{ offset: 1, limit: 2 }], "outline"),
      outlineSymbols: [symbol(5)],
      providerAvailable: true,
    });
    expect(plan.windows.warnings).toEqual([OUTLINE_IGNORED_WINDOWS_WARNING]);
    expect(plan.windows.windows).toEqual([{ offset: 5, limit: 1 }]);
  });

  it("an empty outline serves nothing and names the miss", () => {
    const plan = planRead({
      request: request([], "outline"),
      outlineSymbols: [],
      providerAvailable: true,
    });
    expect(plan.windows.windows).toEqual([]);
    expect(plan.windows.omittedAll).toBe(true);
    expect(plan.windows.warnings).toEqual(["[No symbols found.]"]);
    expect(plan.singlePage).toBeUndefined();
    expect(plan.noteApplies).toBe(false);
    expect(
      planRead({ request: request([], "outline"), providerAvailable: true }).windows.warnings,
    ).toEqual(["[No symbols found.]"]);
  });

  it("an empty outline names ignored caller windows before the miss", () => {
    const plan = planRead({
      request: request([{ offset: 1, limit: 2 }], "outline"),
      outlineSymbols: [],
      providerAvailable: true,
    });
    expect(plan.windows.warnings).toEqual([OUTLINE_IGNORED_WINDOWS_WARNING, "[No symbols found.]"]);
  });

  it("anchor windows need text only outside outline mode", () => {
    expect(
      needsTextForAnchorWindows(
        admitReadRequest({ file: "a.ts", windows: [{ around_anchor: "a1b2" }] }),
      ),
    ).toBe(true);
    expect(
      needsTextForAnchorWindows(
        admitReadRequest({
          file: "a.ts",
          mode: "outline",
          windows: [{ around_anchor: "a1b2" }],
        }),
      ),
    ).toBe(false);
    expect(
      needsTextForAnchorWindows(
        admitReadRequest({ file: "a.ts", windows: [{ offset: 1, limit: 2 }] }),
      ),
    ).toBe(false);
    expect(needsTextForAnchorWindows(admitReadRequest({ file: "a.ts" }))).toBe(false);
  });

  it("the note gate stays closed without a provider, without windows, and when the rung is off", () => {
    const closed = planRead({ request: request(), providerAvailable: true });
    expect(noteWanted(closed, { value: "on" })).toBe(false);
    expect(noteWanted(closed, { value: "off" })).toBe(false);
    expect(noteWanted(closed, undefined)).toBe(false);

    const noProvider = planRead({
      request: request([{ offset: 1, limit: 2 }]),
      providerAvailable: false,
    });
    expect(noteWanted(noProvider, { value: "on" })).toBe(false);

    const open = planRead({
      request: request([{ offset: 1, limit: 2 }]),
      providerAvailable: true,
    });
    expect(noteWanted(open, { value: "on" })).toBe(true);
    expect(noteWanted(open, { value: "off" })).toBe(false);
    expect(noteWanted(open, undefined)).toBe(false);
  });
});

describe("outline fold helpers", () => {
  it("outlineFoldRanges names the closed gaps between served declaration lines", () => {
    expect(outlineFoldRanges([])).toEqual([]);
    expect(outlineFoldRanges([5])).toEqual([]);
    expect(outlineFoldRanges([1, 2, 3])).toEqual([]);
    expect(outlineFoldRanges([2, 5, 9])).toEqual([
      { startLine: 3, endLine: 4 },
      { startLine: 6, endLine: 8 },
    ]);
    expect(outlineFoldRanges([1, 3])).toEqual([{ startLine: 2, endLine: 2 }]);
  });

  it("outlineFoldMarkerWindows accepts only ascending multi-row point windows", () => {
    expect(outlineFoldMarkerWindows(undefined)).toBe(false);
    expect(outlineFoldMarkerWindows([])).toBe(false);
    expect(outlineFoldMarkerWindows([{ offset: 3, limit: 1 }])).toBe(false);
    expect(
      outlineFoldMarkerWindows([
        { offset: 2, limit: 1 },
        { offset: 5, limit: 1 },
        { offset: 9, limit: 1 },
      ]),
    ).toBe(true);
    expect(
      outlineFoldMarkerWindows([
        { offset: 2, limit: 2 },
        { offset: 5, limit: 1 },
      ]),
    ).toBe(false);
    expect(
      outlineFoldMarkerWindows([
        { offset: 5, limit: 1 },
        { offset: 5, limit: 1 },
      ]),
    ).toBe(false);
    expect(
      outlineFoldMarkerWindows([
        { offset: 9, limit: 1 },
        { offset: 5, limit: 1 },
      ]),
    ).toBe(false);
  });
});
