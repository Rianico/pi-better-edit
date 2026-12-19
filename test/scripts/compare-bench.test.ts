/**
 * Baseline-relative benchmark comparison tests (ticket #426): pure ratio/flag logic, missing or
 * unavailable counter handling, formatted output, and the `scripts/compare-bench.mjs` CLI.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareBenchmarks, compareRatio, formatComparison } from "../../scripts/compare-bench.mjs";

const AVAILABLE_BACKEND = {
  name: "darwin-proc_pid_rusage-v4-node-ffi",
  available: true,
  detail: "fake backend",
};

function stats(median: number) {
  return { median, min: median, max: median, values: [median] };
}

function scenario(slug: string, instructions: number, cycles: number) {
  return {
    slug,
    name: `${slug} scenario`,
    instructions: stats(instructions),
    cycles: stats(cycles),
  };
}

function report(
  scenarios: unknown[],
  counterBackend: Record<string, unknown> = AVAILABLE_BACKEND,
): Record<string, unknown> {
  return { counterBackend, scenarios };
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
  });
});

describe("compareBenchmarks reports", () => {
  it("prints candidate/baseline ratios and flags for instructions and cycles", () => {
    const baseline = report([scenario("clean-30k", 1000, 2000), scenario("edit-3k", 1000, 2000)]);
    const candidate = report([scenario("clean-30k", 1100, 2000), scenario("edit-3k", 900, 2010)]);
    const comparison = compareBenchmarks(baseline, candidate);
    expect(comparison.messages).toEqual([]);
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
    const baseline = report(
      [
        scenario("only-baseline", 1000, 2000),
        { slug: "missing-counters", name: "missing counters" },
      ],
      { name: "unavailable", available: false, detail: "unsupported platform linux" },
    );
    const candidate = report(
      [
        scenario("only-candidate", 1000, 2000),
        { slug: "missing-counters", name: "missing counters" },
      ],
      { name: "unavailable", available: false, detail: "unsupported platform linux" },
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
      comparison.messages.some((line) => line.includes("instruction comparison unavailable")),
    ).toBe(true);
    const missing = comparison.scenarios.find((row) => row.slug === "missing-counters");
    expect(missing?.instructions.flag).toBe("unavailable");
    expect(missing?.cycles.flag).toBe("unavailable");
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

    const noMeta = compareBenchmarks({}, {});
    const text = formatComparison(noMeta).join("\n");
    expect(text).toContain("no scenarios present in either report");
    expect(text).toContain("no scenarios array");
    expect(text).toContain("no counterBackend metadata");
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
