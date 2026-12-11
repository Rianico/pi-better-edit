import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PIPELINE = "src/mutation-engine/pipeline.ts";
const CITATION =
  "// Ref: docs/adr/0018-mutation-pipeline-phase-ordering-is-the-atomicity-contract.md";

/**
 * CAND-15 structural pin: the orchestration keeps the ADR-0018 phase order and nothing else.
 * `runMutations` is the wiring between the stage owners, so its size and its call order are the
 * load-bearing statements — a stage body creeping back in, or a reorder, fails here.
 */
function runMutationsBody(): string {
  const source = readFileSync(PIPELINE, "utf-8");
  const start = source.indexOf("async function runMutations(");
  expect(start).toBeGreaterThanOrEqual(0);
  const open = source.indexOf("{", start);
  expect(open).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  throw new Error("unbalanced runMutations body");
}

describe("pipeline stage owners (CAND-15)", () => {
  it("keeps runMutations to the phase order and the wiring (<= 180 lines)", () => {
    const body = runMutationsBody();
    expect(body.split("\n").length).toBeLessThanOrEqual(180);
  });

  it("calls the stages in ADR-0018 order", () => {
    const body = runMutationsBody();
    const stages = [
      "materializeForeignReferences(",
      "loadEditFile(",
      "parseEdits(",
      "assertBatchSpansDisjoint(",
      "runMutateLoop(",
      "finalizeMutation(",
    ];
    const positions = stages.map((stage) => body.indexOf(stage));
    for (let index = 0; index < stages.length; index++) {
      expect(
        positions[index],
        `${stages[index]} must be called inside runMutations`,
      ).toBeGreaterThanOrEqual(0);
    }
    for (let index = 1; index < stages.length; index++) {
      expect(
        positions[index],
        `${stages[index - 1]} must be called before ${stages[index]}`,
      ).toBeGreaterThan(positions[index - 1]!);
    }
  });

  it("keeps the ADR-0018 citation in pipeline.ts and wires the three owners", () => {
    const source = readFileSync(PIPELINE, "utf-8");
    expect(source).toContain(CITATION);
    for (const owner of ["./foreign-prepass.js", "./mutate-loop.js", "./finalize.js"]) {
      expect(source).toContain(`from "${owner}"`);
    }
  });
});
