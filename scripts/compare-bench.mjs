#!/usr/bin/env node
/**
 * Compares two large-edit benchmark JSON reports by deterministic retired-instruction and cycle
 * counters (ticket #426). Ratios are computed only when both reports prove complete, available
 * and matching counters; missing, partial, duplicate or unavailable counters fail closed as
 * `unavailable` with a clear message. Wall/CPU/loadavg fields are diagnostic only and never gate.
 *
 * Exit status is fail-closed: 0 when every backend and scenario comparison is available
 * (regression/improvement are conveyed by flags, not exit status); 1 on unreadable input or any
 * unavailable/incomplete backend or scenario counter. For readable inputs, `--json` is still
 * written on unavailable comparisons; an unreadable input aborts before writing JSON.
 * Usage: node scripts/compare-bench.mjs --baseline <b.json> --candidate <c.json> [--json <out>] [--help]
 */
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const REGRESSION_RATIO = 1.05;
const IMPROVEMENT_RATIO = 0.95;
const USAGE = `Usage:
  node scripts/compare-bench.mjs --baseline <baseline.json> --candidate <candidate.json> [--json <out>]
A comparison is available only when both reports expose an available, named counter backend with
matching names, every scenario exists on both sides without duplicate slugs, with a positive
integer runs, errors === 0, verifiedCount === runs, countersAvailable !== false, both
instructions and cycles stats carry a finite median matching the median of exactly runs finite
sample values (baseline > 0, candidate >= 0). Otherwise both metrics report unavailable with a
message instead of a ratio. Ratio > 1.05 is regression, < 0.95 improvement, otherwise neutral;
wall/CPU/loadavg are diagnostic only.

Exit status is fail-closed: 0 only when both reports expose a complete, available, matching
counter backend and every scenario comparison is available; 1 on unreadable input or any
unavailable/incomplete backend or scenario counter. For readable inputs, --json is still written
when present; unreadable input exits 1 without writing JSON.`;

function sanitizeText(value) {
  let sanitized = "";
  for (const char of String(value)) {
    const code = char.charCodeAt(0);
    sanitized +=
      code <= 0x1f || (code >= 0x7f && code <= 0x9f)
        ? `\\x${code.toString(16).padStart(2, "0")}`
        : char;
  }
  return sanitized;
}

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
  if (!isRecord(report) || !Array.isArray(report.scenarios)) {
    return { map: null, duplicates: [] };
  }
  const map = new Map();
  const duplicates = new Set();
  for (const scenario of report.scenarios) {
    if (!isRecord(scenario) || typeof scenario.slug !== "string") continue;
    if (map.has(scenario.slug)) {
      duplicates.add(scenario.slug);
      continue;
    }
    map.set(scenario.slug, scenario);
  }
  return { map, duplicates: [...duplicates] };
}

function metricMedian(scenario, metric) {
  if (scenario === undefined) return null;
  const stats = scenario[metric];
  if (!isRecord(stats)) return null;
  return finiteNumber(stats.median);
}

function isPositiveInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function statsIssue(stats, runs, baseline) {
  if (!isRecord(stats)) return "stats missing";
  if (!Array.isArray(stats.values)) return "sample values missing";
  if (stats.values.length !== runs) {
    return `expected ${runs} sample values, got ${stats.values.length}`;
  }
  if (!stats.values.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return "sample values contain non-finite numbers";
  }
  const median = finiteNumber(stats.median);
  if (median === null) return "median missing or non-finite";
  if (baseline ? median <= 0 : median < 0) {
    return baseline ? "baseline median must be positive" : "candidate median must be non-negative";
  }
  const sorted = [...stats.values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const computedMedian =
    sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  if (Math.abs(computedMedian - median) > 1e-9 * Math.max(1, Math.abs(median))) {
    return "median does not match sample values";
  }
  return null;
}

function scenarioCompletenessIssue(baselineScenario, candidateScenario) {
  if (!isRecord(baselineScenario) || !isRecord(candidateScenario)) {
    return "scenario missing from one report";
  }
  if (!isPositiveInteger(baselineScenario.runs) || !isPositiveInteger(candidateScenario.runs)) {
    return "runs must be a positive integer on both sides";
  }
  if (
    baselineScenario.countersAvailable === false ||
    candidateScenario.countersAvailable === false
  ) {
    return "scenario counters marked unavailable";
  }
  if (baselineScenario.errors !== 0 || candidateScenario.errors !== 0) {
    return "scenario reported errors";
  }
  if (
    baselineScenario.verifiedCount !== baselineScenario.runs ||
    candidateScenario.verifiedCount !== candidateScenario.runs
  ) {
    return "verifiedCount does not match runs";
  }
  for (const [label, scenario] of [
    ["baseline", baselineScenario],
    ["candidate", candidateScenario],
  ]) {
    for (const metric of ["instructions", "cycles"]) {
      const issue = statsIssue(scenario[metric], scenario.runs, label === "baseline");
      if (issue !== null) return `${label} ${metric}: ${issue}`;
    }
  }
  return null;
}

function unavailableMetric() {
  return { baseline: null, candidate: null, ratio: null, percent: null, flag: "unavailable" };
}

function backendDescriptor(report) {
  if (!isRecord(report) || !isRecord(report.counterBackend)) return null;
  const { name, available, detail } = report.counterBackend;
  if (typeof name !== "string" || name.length === 0) return null;
  return {
    name,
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
  const detail = backend.detail.length > 0 ? ` - ${sanitizeText(backend.detail)}` : "";
  return `${sanitizeText(backend.name)} (${state})${detail}`;
}

function backendMessage(label, backend) {
  if (backend === null) return `${label} report has no counterBackend metadata`;
  if (backend.available) return null;
  const detail = backend.detail.length > 0 ? ` - ${sanitizeText(backend.detail)}` : "";
  return `${label} counter backend unavailable: ${sanitizeText(backend.name)}${detail}`;
}

function duplicateScenarioIssue(slug, baselineInfo, candidateInfo) {
  if (baselineInfo.duplicates.includes(slug)) return "duplicate scenario slug in baseline report";
  if (candidateInfo.duplicates.includes(slug)) return "duplicate scenario slug in candidate report";
  return null;
}

export function compareBenchmarks(baselineReport, candidateReport) {
  const baselineInfo = scenarioMap(baselineReport);
  const candidateInfo = scenarioMap(candidateReport);
  const baselineMap = baselineInfo.map;
  const candidateMap = candidateInfo.map;
  const messages = [];
  if (baselineMap === null) messages.push("baseline report has no scenarios array");
  if (candidateMap === null) messages.push("candidate report has no scenarios array");
  if (baselineInfo.duplicates.length > 0) {
    messages.push(
      `baseline report has duplicate scenario slugs: ${baselineInfo.duplicates.join(", ")}`,
    );
  }
  if (candidateInfo.duplicates.length > 0) {
    messages.push(
      `candidate report has duplicate scenario slugs: ${candidateInfo.duplicates.join(", ")}`,
    );
  }

  const baselineBackend = backendDescriptor(baselineReport);
  const candidateBackend = backendDescriptor(candidateReport);
  for (const [label, backend] of [
    ["baseline", baselineBackend],
    ["candidate", candidateBackend],
  ]) {
    const message = backendMessage(label, backend);
    if (message !== null) messages.push(message);
  }
  let backendIssue = null;
  if (baselineBackend === null || candidateBackend === null) {
    backendIssue = "counter backend metadata missing";
  } else if (!baselineBackend.available || !candidateBackend.available) {
    backendIssue = "counter backend unavailable";
  } else if (baselineBackend.name !== candidateBackend.name) {
    backendIssue = `counter backend differs: baseline=${baselineBackend.name} candidate=${candidateBackend.name}`;
    messages.push(backendIssue);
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
    let note;
    if (baselineScenario === undefined) {
      note = "missing from baseline report";
      messages.push(`scenario ${slug}: ${note}`);
    } else if (candidateScenario === undefined) {
      note = "missing from candidate report";
      messages.push(`scenario ${slug}: ${note}`);
    }
    const issue =
      backendIssue ??
      duplicateScenarioIssue(slug, baselineInfo, candidateInfo) ??
      scenarioCompletenessIssue(baselineScenario, candidateScenario);
    let instructions;
    let cycles;
    if (issue !== null) {
      instructions = unavailableMetric();
      cycles = unavailableMetric();
      messages.push(`scenario ${slug}: counter comparison unavailable (${issue})`);
    } else {
      instructions = compareRatio(
        metricMedian(candidateScenario, "instructions"),
        metricMedian(baselineScenario, "instructions"),
      );
      cycles = compareRatio(
        metricMedian(candidateScenario, "cycles"),
        metricMedian(baselineScenario, "cycles"),
      );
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
  const baselineLabel = sanitizeText(labels.baselineLabel ?? "baseline");
  const candidateLabel = sanitizeText(labels.candidateLabel ?? "candidate");
  const lines = [
    `baseline-relative counter comparison (instructions primary, cycles secondary; ratio > ${REGRESSION_RATIO} regression, ratio < ${IMPROVEMENT_RATIO} improvement; wall/CPU are diagnostic only)`,
    `baseline:  ${baselineLabel} | counter backend: ${describeBackend(comparison.baselineCounterBackend)}`,
    `candidate: ${candidateLabel} | counter backend: ${describeBackend(comparison.candidateCounterBackend)}`,
  ];
  for (const message of comparison.messages) lines.push(`note: ${sanitizeText(message)}`);
  if (comparison.scenarios.length === 0) lines.push("no scenarios present in either report");
  for (const scenario of comparison.scenarios) {
    const suffix = scenario.note === undefined ? "" : ` (${sanitizeText(scenario.note)})`;
    lines.push(`[${sanitizeText(scenario.slug)}] ${sanitizeText(scenario.name)}${suffix}`);
    lines.push(`  instructions: ${formatMetric(scenario.instructions)}`);
    lines.push(`  cycles: ${formatMetric(scenario.cycles)}`);
  }
  return lines;
}

/** True when any backend or scenario counter is unavailable, missing or incomplete. */
export function comparisonHasUnavailable(comparison) {
  if (!isRecord(comparison)) return true;
  const baselineBackend = comparison.baselineCounterBackend;
  const candidateBackend = comparison.candidateCounterBackend;
  if (
    !isRecord(baselineBackend) ||
    !isRecord(candidateBackend) ||
    baselineBackend.available !== true ||
    candidateBackend.available !== true ||
    baselineBackend.name !== candidateBackend.name
  ) {
    return true;
  }
  if (!Array.isArray(comparison.scenarios) || comparison.scenarios.length === 0) return true;
  return comparison.scenarios.some(
    (scenario) =>
      !isRecord(scenario) ||
      scenario.note !== undefined ||
      scenario.instructions?.flag === "unavailable" ||
      scenario.cycles?.flag === "unavailable",
  );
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
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `cannot read ${sanitizeText(kind)} ${sanitizeText(path)}: ${sanitizeText(detail)}`,
    );
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const options = parseArgs(rawArgs);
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
      baseline: sanitizeText(options.baseline),
      candidate: sanitizeText(options.candidate),
      ...comparison,
    };
    await writeFile(options.json, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    console.log(`json written: ${sanitizeText(options.json)}`);
  }
  return comparisonHasUnavailable(comparison) ? 1 : 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(
      `compare-bench: ${sanitizeText(error instanceof Error ? error.message : String(error))}`,
    );
    process.exitCode = 1;
  }
}
