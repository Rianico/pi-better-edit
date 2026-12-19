/**
 * Baseline-relative benchmark comparison tests (ticket #426): pure ratio/flag logic, strict
 * counter-availability gating, formatted output sanitization, and the `scripts/compare-bench.mjs` CLI.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareBenchmarks,
  compareRatio,
  comparisonHasUnavailable,
  formatComparison,
} from "../../scripts/compare-bench.mjs";

const AVAILABLE_BACKEND = {
  name: "darwin-proc_pid_rusage-v4-node-ffi",
  available: true,
  detail: "fake backend",
};

function stats(median: number, values: number[] = [median]) {
  const finite = values.filter((value) => Number.isFinite(value));
  return {
    median,
    min: finite.length > 0 ? Math.min(...finite) : Number.NaN,
    max: finite.length > 0 ? Math.max(...finite) : Number.NaN,
    values,
  };
}

interface ScenarioOverrides {
  runs?: number;
  errors?: number;
  verifiedCount?: number;
  countersAvailable?: boolean;
  instructionValues?: number[];
  cycleValues?: number[];
}

function scenario(
  slug: string,
  instructions: number,
  cycles: number,
  overrides: ScenarioOverrides = {},
) {
  const runs = overrides.runs ?? 1;
  return {
    slug,
    name: `${slug} scenario`,
    runs,
    errors: overrides.errors ?? 0,
    verifiedCount: overrides.verifiedCount ?? runs,
    countersAvailable: overrides.countersAvailable ?? true,
    instructions: stats(instructions, overrides.instructionValues ?? [instructions]),
    cycles: stats(cycles, overrides.cycleValues ?? [cycles]),
  };
}

function report(
  scenarios: unknown[],
  counterBackend: Record<string, unknown> = AVAILABLE_BACKEND,
): Record<string, unknown> {
  return { counterBackend, scenarios };
}

function hasControlChar(line: string): boolean {
  for (const char of line) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

describe("compareRatio ratio flags", () => {
  it("flags ratios above 1.05 as regression and below 0.95 as improvement", () => {
    expect(compareRatio(1060, 1000).flag).toBe("regression");
    expect(compareRatio(1060, 1000).ratio).toBeCloseTo(1.06, 10);
    expect(compareRatio(1050, 1000).flag).toBe("neutral");
    expect(compareRatio(1000, 1000).flag).toBe("neutral");
    expect(compareRatio(950, 1000).flag).toBe("neutral");
    expect(compareRatio(940, 1000).flag).toBe("improvement");
    expect(compareRatio(940, 1000).percent).toBeCloseTo(-6, 10);
  });

  it("reports unavailable ratios for missing, non-finite, or non-positive baselines", () => {
    expect(compareRatio(null, 1000).flag).toBe("unavailable");
    expect(compareRatio(1000, null).flag).toBe("unavailable");
    expect(compareRatio(Number.NaN, 1000).flag).toBe("unavailable");
    expect(compareRatio(1000, 0).flag).toBe("unavailable");
    expect(compareRatio(-1, 1000).flag).toBe("unavailable");
    expect(compareRatio(1000, 0).ratio).toBeNull();
    expect(compareRatio(0, 1000).ratio).toBe(0);
    expect(compareRatio(0, 1000).flag).toBe("improvement");
  });
});

describe("compareBenchmarks reports", () => {
  it("prints candidate/baseline ratios and flags for instructions and cycles", () => {
    const baseline = report([scenario("clean-30k", 1000, 2000), scenario("edit-3k", 1000, 2000)]);
    const candidate = report([scenario("clean-30k", 1100, 2000), scenario("edit-3k", 900, 2010)]);
    const comparison = compareBenchmarks(baseline, candidate);
    expect(comparison.messages).toEqual([]);
    expect(comparisonHasUnavailable(comparison)).toBe(false);
    expect(comparison.scenarios[0]?.instructions.flag).toBe("regression");
    expect(comparison.scenarios[0]?.instructions.ratio).toBeCloseTo(1.1, 10);
    expect(comparison.scenarios[0]?.cycles.flag).toBe("neutral");
    expect(comparison.scenarios[1]?.instructions.flag).toBe("improvement");
    expect(comparison.scenarios[1]?.cycles.flag).toBe("neutral");
    const lines = formatComparison(comparison, {
      baselineLabel: "base.json",
      candidateLabel: "cand.json",
    });
    const text = lines.join("\n");
    expect(text).toContain("base.json");
    expect(text).toContain("cand.json");
    expect(text).toContain("darwin-proc_pid_rusage-v4-node-ffi");
    expect(text).toContain("clean-30k");
    expect(text).toContain("regression");
    expect(text).toContain("improvement");
  });

  it("reports missing scenarios and unavailable counters without throwing", () => {
    const unavailableBackend = {
      name: "unavailable",
      available: false,
      detail: "unsupported platform linux",
    };
    const baseline = report(
      [
        scenario("only-baseline", 1000, 2000),
        { slug: "missing-counters", name: "missing counters" },
      ],
      unavailableBackend,
    );
    const candidate = report(
      [
        scenario("only-candidate", 1000, 2000),
        { slug: "missing-counters", name: "missing counters" },
      ],
      unavailableBackend,
    );
    const comparison = compareBenchmarks(baseline, candidate);
    const text = formatComparison(comparison).join("\n");
    expect(text).toContain("unavailable");
    expect(text).toContain(
      "[only-baseline] only-baseline scenario (missing from candidate report)",
    );
    expect(text).toContain(
      "[only-candidate] only-candidate scenario (missing from baseline report)",
    );
    expect(comparison.messages.some((line) => line.includes("counter backend unavailable"))).toBe(
      true,
    );
    expect(
      comparison.messages.some((line) => line.includes("counter comparison unavailable")),
    ).toBe(true);
    const missing = comparison.scenarios.find((row) => row.slug === "missing-counters");
    expect(missing?.instructions.flag).toBe("unavailable");
    expect(missing?.cycles.flag).toBe("unavailable");
    expect(comparisonHasUnavailable(comparison)).toBe(true);
  });

  it("reports differently named backends and missing metadata", () => {
    const baseline = report([scenario("a", 1000, 2000)], AVAILABLE_BACKEND);
    const candidate = report([scenario("a", 1010, 2010)], {
      name: "other-backend",
      available: true,
      detail: "other",
    });
    const mixed = compareBenchmarks(baseline, candidate);
    expect(mixed.messages.some((line) => line.includes("counter backend differs"))).toBe(true);
    expect(mixed.scenarios[0]?.instructions.flag).toBe("unavailable");
    expect(mixed.scenarios[0]?.cycles.flag).toBe("unavailable");
    expect(mixed.scenarios[0]?.instructions.ratio).toBeNull();
    expect(comparisonHasUnavailable(mixed)).toBe(true);

    const noMeta = compareBenchmarks({}, {});
    const text = formatComparison(noMeta).join("\n");
    expect(text).toContain("no scenarios present in either report");
    expect(text).toContain("no scenarios array");
    expect(text).toContain("no counterBackend metadata");
    expect(comparisonHasUnavailable(noMeta)).toBe(true);
    const reverse = compareBenchmarks(candidate, baseline);
    expect(reverse.messages.some((line) => line.includes("counter backend differs"))).toBe(true);
    expect(reverse.scenarios[0]?.instructions.flag).toBe("unavailable");
    expect(comparisonHasUnavailable(reverse)).toBe(true);
  });

  it("fails closed with no ratio or flag when either backend is unavailable", () => {
    const available = report([scenario("a", 1000, 2000)], AVAILABLE_BACKEND);
    const unavailable = report([scenario("a", 1100, 2000)], {
      name: AVAILABLE_BACKEND.name,
      available: false,
      detail: "counters disabled",
    });
    for (const [baseline, candidate] of [
      [available, unavailable],
      [unavailable, available],
      [unavailable, unavailable],
    ] as const) {
      const comparison = compareBenchmarks(baseline, candidate);
      const row = comparison.scenarios[0]!;
      expect(row.instructions).toEqual({
        baseline: null,
        candidate: null,
        ratio: null,
        percent: null,
        flag: "unavailable",
      });
      expect(row.cycles).toEqual({
        baseline: null,
        candidate: null,
        ratio: null,
        percent: null,
        flag: "unavailable",
      });
      expect(comparison.messages.some((line) => line.includes("counter backend"))).toBe(true);
      expect(comparisonHasUnavailable(comparison)).toBe(true);
    }
  });

  it("fails closed when cycles stats are missing even if instructions are valid", () => {
    const baselineScenario = scenario("a", 1000, 2000);
    const candidateScenario = scenario("a", 1100, 2000);
    delete (candidateScenario as { cycles?: unknown }).cycles;
    const comparison = compareBenchmarks(report([baselineScenario]), report([candidateScenario]));
    const row = comparison.scenarios[0]!;
    expect(row.instructions.flag).toBe("unavailable");
    expect(row.instructions.ratio).toBeNull();
    expect(row.cycles.flag).toBe("unavailable");
    expect(row.cycles.ratio).toBeNull();
    expect(comparison.messages.some((line) => line.includes("cycles"))).toBe(true);
    expect(comparisonHasUnavailable(comparison)).toBe(true);
  });

  it("fails closed on partial sample values, errors, and verifiedCount mismatches", () => {
    const baseline = report([scenario("a", 1000, 2000)]);
    const partialValues = report([
      scenario("a", 1000, 2000, {
        runs: 2,
        instructionValues: [1000],
        cycleValues: [2000, 2000],
      }),
    ]);
    const withErrors = report([scenario("a", 1000, 2000, { errors: 1 })]);
    const verifiedMismatch = report([
      scenario("a", 1000, 2000, {
        runs: 2,
        instructionValues: [1000, 1000],
        cycleValues: [2000, 2000],
        verifiedCount: 1,
      }),
    ]);
    for (const candidate of [partialValues, withErrors, verifiedMismatch]) {
      const comparison = compareBenchmarks(baseline, candidate);
      const row = comparison.scenarios[0]!;
      expect(row.instructions.flag).toBe("unavailable");
      expect(row.instructions.ratio).toBeNull();
      expect(row.cycles.flag).toBe("unavailable");
      expect(row.cycles.ratio).toBeNull();
      expect(
        comparison.messages.some((line) => line.includes("counter comparison unavailable")),
      ).toBe(true);
      expect(comparisonHasUnavailable(comparison)).toBe(true);
    }
  });

  it("fails closed on duplicate slugs, mismatched medians, runs=0, and unnamed backends", () => {
    const baseline = report([scenario("a", 1000, 2000)]);
    const duplicateBaseline = report([scenario("a", 1000, 2000), scenario("a", 1100, 2100)]);
    const duplicateCandidate = report([scenario("a", 1000, 2000), scenario("a", 1100, 2100)]);
    for (const [base, candidate] of [
      [duplicateBaseline, report([scenario("a", 1000, 2000)])],
      [baseline, duplicateCandidate],
    ] as const) {
      const comparison = compareBenchmarks(base, candidate);
      expect(comparison.messages.some((line) => line.includes("duplicate scenario slug"))).toBe(
        true,
      );
      expect(comparison.scenarios[0]?.instructions.flag).toBe("unavailable");
      expect(comparisonHasUnavailable(comparison)).toBe(true);
    }

    const unscopedMedian = scenario("a", 1000, 2000);
    unscopedMedian.instructions.median = 1200;
    const mismatched = compareBenchmarks(baseline, report([unscopedMedian]));
    expect(mismatched.scenarios[0]?.instructions.flag).toBe("unavailable");
    expect(
      mismatched.messages.some((line) => line.includes("median does not match sample values")),
    ).toBe(true);
    expect(comparisonHasUnavailable(mismatched)).toBe(true);

    const zeroRuns = scenario("a", 1000, 2000, {
      runs: 0,
      instructionValues: [],
      cycleValues: [],
    });
    const runsZero = compareBenchmarks(baseline, report([zeroRuns]));
    expect(runsZero.scenarios[0]?.instructions.flag).toBe("unavailable");
    expect(runsZero.messages.some((line) => line.includes("runs must be a positive integer"))).toBe(
      true,
    );

    const unnamed = report([scenario("a", 1000, 2000)], { available: true, detail: "no name" });
    const unnamedComparison = compareBenchmarks(unnamed, report([scenario("a", 1000, 2000)]));
    expect(unnamedComparison.scenarios[0]?.instructions.flag).toBe("unavailable");
    expect(
      unnamedComparison.messages.some((line) => line.includes("counterBackend metadata")),
    ).toBe(true);
    expect(comparisonHasUnavailable(unnamedComparison)).toBe(true);
  });

  it("yields ratio 1.0000 neutral for both metrics on an identical complete report", () => {
    const baseline = report([
      scenario("clean-30k", 1000, 2000, {
        runs: 2,
        instructionValues: [1000, 1000],
        cycleValues: [2000, 2000],
      }),
      scenario("edit-3k", 3000, 4000, {
        runs: 2,
        instructionValues: [3000, 3000],
        cycleValues: [4000, 4000],
      }),
    ]);
    const candidate = JSON.parse(JSON.stringify(baseline)) as Record<string, unknown>;
    const comparison = compareBenchmarks(baseline, candidate);
    expect(comparison.messages).toEqual([]);
    expect(comparisonHasUnavailable(comparison)).toBe(false);
    for (const row of comparison.scenarios) {
      expect(row.instructions.flag).toBe("neutral");
      expect(row.instructions.ratio).toBe(1);
      expect(row.instructions.percent).toBe(0);
      expect(row.cycles.flag).toBe("neutral");
      expect(row.cycles.ratio).toBe(1);
      expect(row.cycles.percent).toBe(0);
    }
    const lines = formatComparison(comparison);
    const scenarioText = lines.slice(3).join("\n");
    expect(scenarioText).toContain("ratio=1.0000");
    expect(scenarioText).toContain("neutral");
    expect(scenarioText).not.toContain("regression");
    expect(scenarioText).not.toContain("improvement");
  });

  it("escapes control characters from untrusted labels and report metadata", () => {
    const evil = "\x1b[31mred\ninjected\x00\x7f\x85";
    const baseline = report([{ ...scenario(`slug${evil}`, 1000, 2000), name: `name${evil}` }], {
      name: `backend${evil}`,
      available: true,
      detail: `detail${evil}`,
    });
    const candidate = report([scenario(`slug${evil}`, 1100, 2000)]);
    const comparison = compareBenchmarks(baseline, candidate);
    const lines = formatComparison(comparison, {
      baselineLabel: `base${evil}.json`,
      candidateLabel: `cand${evil}.json`,
    });
    expect(lines.every((line) => !hasControlChar(line))).toBe(true);
    const text = lines.join("\n");
    expect(text).toContain("\\x1b");
    expect(text).toContain("\\x0a");
    expect(text).toContain("\\x85");
  });
});

describe("compare-bench CLI", () => {
  it("writes comparison JSON and errors clearly on unreadable baseline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "compare-bench-test-"));
    try {
      const baselinePath = join(dir, "baseline.json");
      const candidatePath = join(dir, "candidate.json");
      const outPath = join(dir, "compare.json");
      await writeFile(
        baselinePath,
        JSON.stringify(report([scenario("clean-30k", 1000, 2000)])),
        "utf-8",
      );
      await writeFile(
        candidatePath,
        JSON.stringify(report([scenario("clean-30k", 1100, 2000)])),
        "utf-8",
      );
      const result = spawnSync(
        process.execPath,
        [
          "scripts/compare-bench.mjs",
          "--baseline",
          baselinePath,
          "--candidate",
          candidatePath,
          "--json",
          outPath,
        ],
        { cwd: process.cwd(), encoding: "utf-8" },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("clean-30k");
      expect(result.stdout).toContain("regression");
      const written = JSON.parse(await readFile(outPath, "utf-8"));
      expect(written.scenarios[0].instructions.flag).toBe("regression");
      expect(written.scenarios[0].cycles.flag).toBe("neutral");

      const missing = spawnSync(
        process.execPath,
        [
          "scripts/compare-bench.mjs",
          "--baseline",
          join(dir, "absent.json"),
          "--candidate",
          candidatePath,
        ],
        { cwd: process.cwd(), encoding: "utf-8" },
      );
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain("cannot read baseline");
      const interruptedOut = join(dir, "interrupted.json");
      const interrupted = spawnSync(
        process.execPath,
        [
          "scripts/compare-bench.mjs",
          "--baseline",
          join(dir, "absent.json"),
          "--candidate",
          candidatePath,
          "--json",
          interruptedOut,
        ],
        { cwd: process.cwd(), encoding: "utf-8" },
      );
      expect(interrupted.status).toBe(1);
      await expect(readFile(interruptedOut, "utf-8")).rejects.toThrow();

      const evilPath = join(dir, "bad-\x1b-\x85.json");
      const sanitizedError = spawnSync(
        process.execPath,
        ["scripts/compare-bench.mjs", "--baseline", evilPath, "--candidate", candidatePath],
        { cwd: process.cwd(), encoding: "utf-8" },
      );
      expect(sanitizedError.status).toBe(1);
      expect(
        sanitizedError.stderr
          .trimEnd()
          .split("\n")
          .every((line) => !hasControlChar(line)),
      ).toBe(true);
      expect(sanitizedError.stderr).toContain("\\x1b");
      expect(sanitizedError.stderr).toContain("\\x85");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exits non-zero on unavailable counters while still writing the JSON report", async () => {
    const dir = await mkdtemp(join(tmpdir(), "compare-bench-test-"));
    try {
      const baselinePath = join(dir, "baseline.json");
      const candidatePath = join(dir, "candidate.json");
      const outPath = join(dir, "compare.json");
      const unavailableBackend = {
        name: "unavailable",
        available: false,
        detail: "unsupported platform linux",
      };
      await writeFile(
        baselinePath,
        JSON.stringify(report([scenario("clean-30k", 1000, 2000)], unavailableBackend)),
        "utf-8",
      );
      await writeFile(
        candidatePath,
        JSON.stringify(report([scenario("clean-30k", 1100, 2000)], unavailableBackend)),
        "utf-8",
      );
      const result = spawnSync(
        process.execPath,
        [
          "scripts/compare-bench.mjs",
          "--baseline",
          baselinePath,
          "--candidate",
          candidatePath,
          "--json",
          outPath,
        ],
        { cwd: process.cwd(), encoding: "utf-8" },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("unavailable");
      const written = JSON.parse(await readFile(outPath, "utf-8"));
      expect(written.scenarios[0].instructions.flag).toBe("unavailable");
      expect(written.scenarios[0].instructions.ratio).toBeNull();
      expect(written.scenarios[0].cycles.flag).toBe("unavailable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
