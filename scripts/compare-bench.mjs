#!/usr/bin/env node
/**
 * Compares two large-edit benchmark JSON reports by deterministic retired-instruction and cycle
 * counters (ticket #426). Candidate/baseline medians produce per-scenario ratios: a ratio above
 * 1.05 is flagged `regression`, below 0.95 `improvement`, otherwise `neutral`. Wall/CPU/loadavg
 * fields are diagnostic only and never gate. Missing or unavailable counters report as
 * unavailable with a clear message instead of throwing; no new dependency is used.
 *
 * Usage:
 *   node scripts/compare-bench.mjs --baseline <baseline.json> --candidate <candidate.json> [--json <out>]
 */
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const REGRESSION_RATIO = 1.05;
const IMPROVEMENT_RATIO = 0.95;

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function compareRatio(candidate, baseline) {
  const candidateValue = finiteNumber(candidate);
  const baselineValue = finiteNumber(baseline);
  if (
    candidateValue === null ||
    baselineValue === null ||
    candidateValue < 0 ||
    baselineValue <= 0
  ) {
    return {
      baseline: baselineValue,
      candidate: candidateValue,
      ratio: null,
      percent: null,
      flag: "unavailable",
    };
  }
  const ratio = candidateValue / baselineValue;
  const flag =
    ratio > REGRESSION_RATIO ? "regression" : ratio < IMPROVEMENT_RATIO ? "improvement" : "neutral";
  return {
    baseline: baselineValue,
    candidate: candidateValue,
    ratio,
    percent: (ratio - 1) * 100,
    flag,
  };
}

function scenarioMap(report) {
  if (!isRecord(report) || !Array.isArray(report.scenarios)) return null;
  const map = new Map();
  for (const scenario of report.scenarios) {
    if (!isRecord(scenario) || typeof scenario.slug !== "string") continue;
    map.set(scenario.slug, scenario);
  }
  return map;
}

function metricMedian(scenario, metric) {
  if (scenario === undefined) return null;
  const stats = scenario[metric];
  if (!isRecord(stats)) return null;
  return finiteNumber(stats.median);
}

function backendDescriptor(report) {
  if (!isRecord(report) || !isRecord(report.counterBackend)) return null;
  const { name, available, detail } = report.counterBackend;
  return {
    name: typeof name === "string" ? name : "unknown",
    available: available === true,
    detail: typeof detail === "string" ? detail : "",
  };
}

function formatCount(value) {
  return value === null ? "n/a" : Math.round(value).toLocaleString("en-US");
}

function formatMetric(metric) {
  if (metric.ratio === null || metric.percent === null) {
    return `unavailable (baseline=${formatCount(metric.baseline)} candidate=${formatCount(metric.candidate)})`;
  }
  const sign = metric.percent >= 0 ? "+" : "";
  return `candidate=${formatCount(metric.candidate)} baseline=${formatCount(metric.baseline)} ratio=${metric.ratio.toFixed(4)} (${sign}${metric.percent.toFixed(2)}%) ${metric.flag}`;
}

function describeBackend(backend) {
  if (backend === null) return "not reported";
  const state = backend.available ? "available" : "unavailable";
  const detail = backend.detail.length > 0 ? ` - ${backend.detail}` : "";
  return `${backend.name} (${state})${detail}`;
}

function backendMessage(label, backend) {
  if (backend === null) return `${label} report has no counterBackend metadata`;
  if (backend.available) return null;
  const detail = backend.detail.length > 0 ? ` - ${backend.detail}` : "";
  return `${label} counter backend unavailable: ${backend.name}${detail}`;
}

export function compareBenchmarks(baselineReport, candidateReport) {
  const baselineMap = scenarioMap(baselineReport);
  const candidateMap = scenarioMap(candidateReport);
  const messages = [];
  if (baselineMap === null) messages.push("baseline report has no scenarios array");
  if (candidateMap === null) messages.push("candidate report has no scenarios array");

  const baselineBackend = backendDescriptor(baselineReport);
  const candidateBackend = backendDescriptor(candidateReport);
  for (const [label, backend] of [
    ["baseline", baselineBackend],
    ["candidate", candidateBackend],
  ]) {
    const message = backendMessage(label, backend);
    if (message !== null) messages.push(message);
  }
  if (
    baselineBackend !== null &&
    candidateBackend !== null &&
    baselineBackend.available &&
    candidateBackend.available &&
    baselineBackend.name !== candidateBackend.name
  ) {
    messages.push(
      `counter backend differs: baseline=${baselineBackend.name} candidate=${candidateBackend.name}`,
    );
  }

  const baselineSlugs = baselineMap === null ? [] : [...baselineMap.keys()];
  const candidateSlugs = candidateMap === null ? [] : [...candidateMap.keys()];
  const slugs = [
    ...baselineSlugs,
    ...candidateSlugs.filter((slug) => !baselineSlugs.includes(slug)),
  ];
  const scenarios = [];
  for (const slug of slugs) {
    const baselineScenario = baselineMap === null ? undefined : baselineMap.get(slug);
    const candidateScenario = candidateMap === null ? undefined : candidateMap.get(slug);
    const fallbackName = typeof slug === "string" ? slug : "scenario";
    const name =
      (typeof candidateScenario?.name === "string" && candidateScenario.name) ||
      (typeof baselineScenario?.name === "string" && baselineScenario.name) ||
      fallbackName;
    const instructions = compareRatio(
      metricMedian(candidateScenario, "instructions"),
      metricMedian(baselineScenario, "instructions"),
    );
    const cycles = compareRatio(
      metricMedian(candidateScenario, "cycles"),
      metricMedian(baselineScenario, "cycles"),
    );
    let note;
    if (baselineScenario === undefined) {
      note = "missing from baseline report";
      messages.push(`scenario ${slug}: ${note}`);
    } else if (candidateScenario === undefined) {
      note = "missing from candidate report";
      messages.push(`scenario ${slug}: ${note}`);
    }
    if (baselineScenario !== undefined && candidateScenario !== undefined) {
      if (instructions.flag === "unavailable") {
        messages.push(
          `scenario ${slug}: instruction comparison unavailable (baseline=${formatCount(instructions.baseline)} candidate=${formatCount(instructions.candidate)})`,
        );
      }
      if (cycles.flag === "unavailable") {
        messages.push(
          `scenario ${slug}: cycle comparison unavailable (baseline=${formatCount(cycles.baseline)} candidate=${formatCount(cycles.candidate)})`,
        );
      }
    }
    scenarios.push({
      slug,
      name,
      ...(note === undefined ? {} : { note }),
      instructions,
      cycles,
    });
  }

  return {
    baselineCounterBackend: baselineBackend,
    candidateCounterBackend: candidateBackend,
    messages,
    scenarios,
  };
}

export function formatComparison(comparison, labels = {}) {
  const baselineLabel = labels.baselineLabel ?? "baseline";
  const candidateLabel = labels.candidateLabel ?? "candidate";
  const lines = [
    `baseline-relative counter comparison (instructions primary, cycles secondary; ratio > ${REGRESSION_RATIO} regression, ratio < ${IMPROVEMENT_RATIO} improvement; wall/CPU are diagnostic only)`,
    `baseline:  ${baselineLabel} | counter backend: ${describeBackend(comparison.baselineCounterBackend)}`,
    `candidate: ${candidateLabel} | counter backend: ${describeBackend(comparison.candidateCounterBackend)}`,
  ];
  for (const message of comparison.messages) lines.push(`note: ${message}`);
  if (comparison.scenarios.length === 0) lines.push("no scenarios present in either report");
  for (const scenario of comparison.scenarios) {
    const suffix = scenario.note === undefined ? "" : ` (${scenario.note})`;
    lines.push(`[${scenario.slug}] ${scenario.name}${suffix}`);
    lines.push(`  instructions: ${formatMetric(scenario.instructions)}`);
    lines.push(`  cycles: ${formatMetric(scenario.cycles)}`);
  }
  return lines;
}

function parseArgs(argv) {
  const options = { baseline: undefined, candidate: undefined, json: undefined };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--baseline" || arg === "--candidate" || arg === "--json") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0) throw new Error(`${arg} needs a path`);
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    const match = /^--(baseline|candidate|json)=(.+)$/.exec(arg);
    if (match !== null) {
      options[match[1]] = match[2];
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (options.baseline === undefined) throw new Error("--baseline <baseline.json> is required");
  if (options.candidate === undefined) throw new Error("--candidate <candidate.json> is required");
  return options;
}

async function readReport(kind, path) {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
    if (!isRecord(parsed)) throw new Error("expected a JSON object");
    return parsed;
  } catch (error) {
    throw new Error(
      `cannot read ${kind} ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const baselineReport = await readReport("baseline", options.baseline);
  const candidateReport = await readReport("candidate", options.candidate);
  const comparison = compareBenchmarks(baselineReport, candidateReport);
  for (const line of formatComparison(comparison, {
    baselineLabel: options.baseline,
    candidateLabel: options.candidate,
  })) {
    console.log(line);
  }
  if (options.json !== undefined) {
    const payload = {
      baseline: options.baseline,
      candidate: options.candidate,
      ...comparison,
    };
    await writeFile(options.json, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    console.log(`json written: ${options.json}`);
  }
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`compare-bench: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
