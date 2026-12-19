/**
 * Dev-only large-file benchmark worker (tickets #405 / #410 / #426), run through the registered
 * `read` and `edit` tools against a sandboxed store. Bundled and spawned per scenario by
 * `scripts/bench-large-edit.mjs`.
 *
 * Every timed sample uses a fresh fixture path AND a fresh session key, so leases, served rows
 * and snapshot lineage cannot leak across runs. Each timed call records retired instructions and
 * cycles (null when no process counter backend is available) plus diagnostic wall time and
 * `process.cpuUsage()` delta; edit scenarios verify the exact post-edit bytes on disk, and read
 * scenarios verify served rows and the target line. Wall/CPU/loadavg never gate pass/fail.
 * Compare runs with `scripts/compare-bench.mjs` or `--baseline` via the runner.
 */
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import register from "../index";
import { initHasher } from "../src/hashline/hash-identity.js";
import { shutdownHashStore } from "../src/hash-store";
import { createProcessCounters, type ProcessCounters } from "./lib/process-counters";
import { sandboxEnv } from "./lib/sandbox-env.mjs";

type Tool = {
  name: string;
  prepareArguments?: (params: unknown) => unknown;
  execute: (
    id: string,
    params: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ content: Array<{ text?: string }>; details?: unknown }>;
};

type Ctx = {
  cwd: string;
  hasUI: boolean;
  ui: { notify(message: string, level?: string): void };
  sessionManager: { getSessionId(): string };
};

function makeRegistry(): { readTool: Tool; editTool: Tool } {
  const tools = new Map<string, Tool>();
  const pi = {
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    on() {},
  };
  register(pi as never);
  const readTool = tools.get("read");
  const editTool = tools.get("edit");
  if (readTool === undefined) throw new Error("bench: the read tool did not register");
  if (editTool === undefined) throw new Error("bench: the edit tool did not register");
  return { readTool, editTool };
}

let requestSeq = 0;
const nextRequestId = (): string => `bench-${++requestSeq}`;

const makeCtx = (cwd: string, sessionId: string): Ctx => ({
  cwd,
  hasUI: false,
  ui: { notify() {} },
  sessionManager: { getSessionId: () => sessionId },
});

async function invokeTool(
  tool: Tool,
  params: unknown,
  ctx: Ctx,
): Promise<{ content: Array<{ text?: string }> }> {
  const prepared = tool.prepareArguments ? tool.prepareArguments(params) : params;
  return tool.execute(nextRequestId(), prepared, undefined, undefined, ctx);
}

function resultText(result: { content: Array<{ text?: string }> }, label: string): string {
  const text = result.content[0]?.text;
  if (typeof text !== "string") throw new Error(`${label}: tool result carried no text content`);
  return text;
}

/** Scan served rows once: count them and extract anchors for the wanted line contents. */
function scanReadRows(
  text: string,
  wanted: ReadonlySet<string>,
): { rowCount: number; anchors: Map<string, string>; contents: string[] } {
  const anchors = new Map<string, string>();
  const contents: string[] = [];
  let rowCount = 0;
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const row = text.slice(start, end);
    if (row.length >= 5 && row.charCodeAt(4) === 0x2502) {
      const hash = row.slice(0, 4);
      if (/^[A-Za-z0-9]{4}$/.test(hash)) {
        rowCount++;
        const content = row.slice(5);
        contents.push(content);
        if (wanted.has(content)) anchors.set(content, hash);
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return { rowCount, anchors, contents };
}

function verifyReadResult(
  text: string,
  expectedLines: number,
  readWindow: { offset: number; limit: number } | undefined,
  targetLine: string,
): boolean {
  const { rowCount, anchors, contents } = scanReadRows(text, new Set([targetLine]));
  if (rowCount === 0 || rowCount > expectedLines) return false;
  if (readWindow === undefined) return anchors.has(targetLine);
  const expectedCount = Math.min(readWindow.limit, expectedLines - readWindow.offset + 1);
  if (rowCount > expectedCount) return false;
  const truncated =
    /stopped at|\[Window does not fit|\[Read budget exhausted|\[Line \d+: .*not shown\.\]/.test(
      text,
    );
  if (!truncated && rowCount !== expectedCount) return false;
  for (let index = 0; index < rowCount; index++) {
    if (contents[index] !== `item_${readWindow.offset + index}`) return false;
  }
  return anchors.has(targetLine);
}

type BaseCacheEntry = { lines: string[]; content: string };
const baseCache = new Map<number, BaseCacheEntry>();

function baseFixture(lines: number): BaseCacheEntry {
  let cached = baseCache.get(lines);
  if (cached === undefined) {
    const array = Array.from({ length: lines }, (_, index) => `item_${index + 1}`);
    cached = { lines: array, content: `${array.join("\n")}\n` };
    baseCache.set(lines, cached);
  }
  return cached;
}

function replacementFor(target: number, tag: string): string {
  return `x${target}-${tag}`;
}

function contentWithReplacements(
  lines: readonly string[],
  replacements: ReadonlyMap<number, string>,
): string {
  const next = [...lines];
  for (const [target, replacement] of replacements) next[target - 1] = replacement;
  return `${next.join("\n")}\n`;
}

type TimedOutcome<T> = {
  value?: T;
  wallMs: number;
  cpuMs: number;
  instructions: number | null;
  cycles: number | null;
  error?: unknown;
};

async function timedCall<T>(
  fn: () => Promise<T>,
  counters: ProcessCounters,
): Promise<TimedOutcome<T>> {
  const counterStart = counters.snapshot();
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  try {
    const value = await fn();
    const wallMs = performance.now() - wallStart;
    const cpu = process.cpuUsage(cpuStart);
    const counterDelta = counters.diff(counterStart, counters.snapshot());
    return {
      value,
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      instructions: counterDelta.instructions,
      cycles: counterDelta.cycles,
    };
  } catch (error) {
    const wallMs = performance.now() - wallStart;
    const cpu = process.cpuUsage(cpuStart);
    const counterDelta = counters.diff(counterStart, counters.snapshot());
    return {
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      instructions: counterDelta.instructions,
      cycles: counterDelta.cycles,
      error,
    };
  }
}

type ScenarioKind = "edit" | "drift" | "batch" | "coldRead" | "warmRead";

type ScenarioSpec = {
  slug: string;
  name: string;
  kind: ScenarioKind;
  lines: number;
  targets: number[];
  runs: number;
  readWindow?: { offset: number; limit: number };
};

type SampleRecord = {
  run: number;
  wallMs: number;
  cpuMs: number;
  instructions: number | null;
  cycles: number | null;
  ok: boolean;
  verified: boolean;
  error?: string;
};

type Stats = { median: number; min: number; max: number; values: number[] };

function summarize(values: readonly number[]): Stats {
  if (values.length === 0)
    return { median: Number.NaN, min: Number.NaN, max: Number.NaN, values: [] };
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return { median, min: sorted[0]!, max: sorted[sorted.length - 1]!, values: [...values] };
}

function limiterNote(medianCpuRatio: number): string {
  if (!Number.isFinite(medianCpuRatio)) return "unmeasurable";
  if (medianCpuRatio >= 0.8) return "CPU-bound (process cpu ≈ wall; single-core limiter)";
  if (medianCpuRatio <= 0.4) return "wall/IO-bound (process cpu ≪ wall)";
  return "mixed (process cpu < wall; some waiting)";
}

type ScenarioReport = {
  slug: string;
  name: string;
  kind: ScenarioKind;
  lines: number;
  runs: number;
  errors: number;
  verifiedCount: number;
  instructions: Stats;
  cycles: Stats;
  countersAvailable: boolean;
  wallMs: Stats;
  cpuMs: Stats;
  cpuWallRatio: Stats;
  limiter: string;
  loadavg: { start: number[]; end: number[] };
  errorMessages: string[];
  samples: SampleRecord[];
};

function redactTempPaths(message: string, fixtureRoot: string): string {
  return message
    .split(fixtureRoot)
    .join("<fixture>")
    .split(sandboxDir)
    .join("<store>")
    .split(tmpdir())
    .join("<tmp>");
}

async function runEditSample(
  spec: ScenarioSpec,
  run: number,
  fixtureRoot: string,
  readTool: Tool,
  editTool: Tool,
  counters: ProcessCounters,
): Promise<SampleRecord> {
  const relPath = `${spec.slug}-run-${run}.txt`;
  const absPath = join(fixtureRoot, relPath);
  const sessionId = `bench-${spec.slug}-run-${run}`;
  const ctx = makeCtx(fixtureRoot, sessionId);
  const base = baseFixture(spec.lines);
  const targetSet = new Set(spec.targets.map((target) => base.lines[target - 1]!));
  const errorMessages: string[] = [];

  const record = (
    outcome: TimedOutcome<unknown>,
    verified: boolean,
    setupError?: string,
  ): SampleRecord => {
    if (setupError !== undefined) errorMessages.push(redactTempPaths(setupError, fixtureRoot));
    if (outcome.error !== undefined) {
      const outcomeMessage =
        outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      errorMessages.push(redactTempPaths(outcomeMessage, fixtureRoot));
    }
    const ok = setupError === undefined && outcome.error === undefined && verified;
    return {
      run,
      wallMs: outcome.wallMs,
      cpuMs: outcome.cpuMs,
      instructions: outcome.instructions,
      cycles: outcome.cycles,
      ok,
      verified,
      ...(errorMessages.length > 0 ? { error: errorMessages.join(" | ") } : {}),
    };
  };

  try {
    await writeFile(absPath, base.content, "utf-8");
    const windows = spec.targets.map((target) => ({
      offset: target,
      limit: 1,
    }));
    const readResult = await invokeTool(readTool, { file: relPath, windows }, ctx);
    const readText = resultText(readResult, `${spec.slug} setup read`);
    const { rowCount, anchors } = scanReadRows(readText, targetSet);
    if (rowCount === 0) throw new Error("setup read served no rows");

    const edits = spec.targets.map((target, index) => {
      const line = base.lines[target - 1]!;
      const anchor = anchors.get(line);
      if (anchor === undefined) throw new Error(`setup read had no anchor for line ${target}`);
      const tag = spec.kind === "batch" ? `batch-edited-${index + 1}` : "edited";
      return {
        at: "in-place",
        anchor_from: anchor,
        anchor_to: anchor,
        text: replacementFor(target, tag),
      };
    });

    const replacements = new Map<number, string>();
    spec.targets.forEach((target, index) => {
      const tag = spec.kind === "batch" ? `batch-edited-${index + 1}` : "edited";
      replacements.set(target, replacementFor(target, tag));
    });

    let expected = contentWithReplacements(base.lines, replacements);
    if (spec.kind === "drift") {
      const headerLines = Array.from(
        { length: 5 },
        (_, index) => `inserted drift line ${index + 1}`,
      );
      const drifted = `${headerLines.join("\n")}\n${base.content}`;
      await writeFile(absPath, drifted, "utf-8");
      expected = `${headerLines.join("\n")}\n${expected}`;
    }

    const outcome = await timedCall(
      () => invokeTool(editTool, { file: relPath, edits }, ctx),
      counters,
    );
    let verified = false;
    if (outcome.error === undefined) {
      try {
        const actual = await readFile(absPath, "utf-8");
        verified = actual === expected;
        if (!verified) {
          const actualLines = actual.split("\n");
          const expectedLines = expected.split("\n");
          let firstDiff = 0;
          while (
            firstDiff < actualLines.length &&
            firstDiff < expectedLines.length &&
            actualLines[firstDiff] === expectedLines[firstDiff]
          ) {
            firstDiff++;
          }
          errorMessages.push(
            `post-edit bytes differ: actual=${actual.length} expected=${expected.length} firstDiffLine=${firstDiff + 1} actual=${JSON.stringify(actualLines[firstDiff] ?? "<eof>")} expected=${JSON.stringify(expectedLines[firstDiff] ?? "<eof>")}`,
          );
        }
      } catch (error) {
        errorMessages.push(
          `post-edit verification read failed: ${redactTempPaths(error instanceof Error ? error.message : String(error), fixtureRoot)}`,
        );
      }
    }
    return record(outcome, verified);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      run,
      wallMs: Number.NaN,
      cpuMs: Number.NaN,
      instructions: null,
      cycles: null,
      ok: false,
      verified: false,
      error: `setup failed: ${redactTempPaths(message, fixtureRoot)}`,
    };
  } finally {
    await unlink(absPath).catch(() => {});
  }
}

async function runReadSample(
  spec: ScenarioSpec,
  run: number,
  fixtureRoot: string,
  readTool: Tool,
  counters: ProcessCounters,
): Promise<SampleRecord> {
  const relPath = `${spec.slug}-run-${run}.txt`;
  const absPath = join(fixtureRoot, relPath);
  const sessionId = `bench-${spec.slug}-run-${run}`;
  const ctx = makeCtx(fixtureRoot, sessionId);
  const base = baseFixture(spec.lines);
  const targetLine = base.lines[(spec.readWindow?.offset ?? 1) - 1]!;

  try {
    await writeFile(absPath, base.content, "utf-8");
    const readParams =
      spec.readWindow === undefined
        ? { file: relPath }
        : { file: relPath, windows: [spec.readWindow] };
    if (spec.kind === "warmRead") {
      const warmup = await invokeTool(readTool, readParams, ctx);
      const warmupText = resultText(warmup, `${spec.slug} warmup read`);
      if (!verifyReadResult(warmupText, spec.lines, spec.readWindow, targetLine)) {
        throw new Error(`warmup read verification failed for ${spec.lines} lines`);
      }
    }
    const outcome = await timedCall(() => invokeTool(readTool, readParams, ctx), counters);
    let verified = false;
    let failure = outcome.error;
    if (outcome.error === undefined && outcome.value !== undefined) {
      try {
        const text = resultText(
          outcome.value as { content: Array<{ text?: string }> },
          `${spec.slug} timed read`,
        );
        verified = verifyReadResult(text, spec.lines, spec.readWindow, targetLine);
        if (!verified) {
          failure = new Error(`timed read verification failed for ${spec.lines} lines`);
        }
      } catch (error) {
        failure = error;
      }
    }
    const ok = outcome.error === undefined && verified;
    const message =
      failure === undefined
        ? undefined
        : failure instanceof Error
          ? failure.message
          : String(failure);
    return {
      run,
      wallMs: outcome.wallMs,
      cpuMs: outcome.cpuMs,
      instructions: outcome.instructions,
      cycles: outcome.cycles,
      ok,
      verified,
      ...(message !== undefined ? { error: redactTempPaths(message, fixtureRoot) } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      run,
      wallMs: Number.NaN,
      cpuMs: Number.NaN,
      instructions: null,
      cycles: null,
      ok: false,
      verified: false,
      error: `setup failed: ${redactTempPaths(message, fixtureRoot)}`,
    };
  } finally {
    await unlink(absPath).catch(() => {});
  }
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === flag) return argv[index + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

type OnlySelection = { ok: true; only: Set<string> | undefined } | { ok: false; message: string };

function parseOnlyArg(argv: readonly string[]): OnlySelection {
  let present = false;
  let value: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--only") {
      present = true;
      const next = argv[index + 1];
      value = next === undefined || next.startsWith("--") ? undefined : next;
      if (value !== undefined) index += 1;
    } else if (arg.startsWith("--only=")) {
      present = true;
      value = arg.slice("--only=".length);
    }
  }
  if (!present) return { ok: true, only: undefined };
  if (value === undefined || value.length === 0) {
    return { ok: false, message: "--only requires a non-empty comma-separated scenario list" };
  }
  const tokens = value.split(",");
  if (tokens.some((slug) => slug.length === 0)) {
    return {
      ok: false,
      message: `--only contains an empty scenario slug in ${JSON.stringify(value)}`,
    };
  }
  const valid = SCENARIOS.map((spec) => spec.slug);
  const validSet = new Set(valid);
  const unknown = tokens.filter((slug) => !validSet.has(slug));
  if (unknown.length > 0) {
    return {
      ok: false,
      message: `unknown scenario ${unknown.map((slug) => JSON.stringify(slug)).join(", ")}`,
    };
  }
  return { ok: true, only: new Set(tokens) };
}

const WARMUP_RUNS = 3;
const SCENARIOS: ScenarioSpec[] = [
  {
    slug: "clean-30k",
    name: "clean 30k single anchored edit",
    kind: "edit",
    lines: 30_000,
    targets: [25_000],
    runs: 5,
  },
  {
    slug: "drift-30k",
    name: "drift 30k single anchored edit (+5 lines at top)",
    kind: "drift",
    lines: 30_000,
    targets: [25_000],
    runs: 5,
  },
  {
    slug: "edit-3k",
    name: "3k single anchored edit",
    kind: "edit",
    lines: 3_000,
    targets: [2_500],
    runs: 5,
  },
  {
    slug: "edit-100k",
    name: "100k single anchored edit",
    kind: "edit",
    lines: 100_000,
    targets: [99_500],
    runs: 5,
  },
  {
    slug: "batch-30k",
    name: "batch 5 anchored edits on 30k (one call)",
    kind: "batch",
    lines: 30_000,
    targets: [3_000, 9_000, 15_000, 21_000, 27_000],
    runs: 5,
  },
  {
    slug: "cold-read-30k",
    name: "cold first read 30k",
    kind: "coldRead",
    lines: 30_000,
    targets: [],
    runs: 5,
    readWindow: { offset: 1, limit: 2_000 },
  },
  {
    slug: "warm-read-30k",
    name: "warm read 30k",
    kind: "warmRead",
    lines: 30_000,
    targets: [],
    runs: 5,
    readWindow: { offset: 1, limit: 2_000 },
  },
];

const argv = process.argv.slice(2);
const worker = argv.includes("--worker");
if (argv.includes("--list-scenarios")) {
  console.log(JSON.stringify(SCENARIOS.map(({ slug, name }) => ({ slug, name }))));
  process.exit(0);
}

const onlySelection = parseOnlyArg(argv);
if (!onlySelection.ok) {
  console.error(
    `bench: ${onlySelection.message}. Valid scenarios: ${SCENARIOS.map((spec) => spec.slug).join(", ")}`,
  );
  process.exit(1);
}
const only = onlySelection.only;
const storeArg = flagValue(argv, "--store");
const ownsSandbox = storeArg === undefined;
const sandboxDir = storeArg ?? (await mkdtemp(join(tmpdir(), "pi-bench-large-store-")));
Object.assign(process.env, sandboxEnv(sandboxDir));

const fixtureRoot = await mkdtemp(join(tmpdir(), "pi-bench-large-fixture-"));
const loadStart = loadavg();
const hostInfo = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpus: availableParallelism(),
};
const counters = createProcessCounters();
const diagnostics = {
  note: "wallMs, cpuMs, cpuWallRatio and loadavg are diagnostic only; no gate depends on elapsed time",
  wallMs: "diagnostic/no gate",
  cpuMs: "diagnostic/no gate",
  cpuWallRatio: "diagnostic/no gate",
  loadavg: "diagnostic/no gate",
};

let totalErrors = 0;
const reports: ScenarioReport[] = [];

try {
  await initHasher();
  const { readTool, editTool } = makeRegistry();
  if (!worker) {
    console.log("pi-better-edit large-file benchmark (dev-only, registered read/edit tools)");
    console.log(
      `host: ${hostInfo.platform}/${hostInfo.arch}, ${hostInfo.cpus} logical CPUs, Node ${hostInfo.node}`,
    );
    console.log(`loadavg start: ${loadStart.map((v) => v.toFixed(2)).join(" ")}`);
    console.log(
      `counter backend: ${counters.backend.name} (${counters.backend.available ? "available" : "unavailable"}) - ${counters.backend.detail}`,
    );
    console.log(
      "diagnostics: wall/CPU/loadavg are diagnostic only; no pass/fail gate uses milliseconds",
    );
    console.log(
      "isolation: fresh fixture path + fresh session key per run; sandboxed store from runner",
    );
  }

  for (const spec of SCENARIOS) {
    if (only !== undefined && !only.has(spec.slug)) continue;
    // Ref: https://github.com/Rianico/pi-better-edit/issues/426 — unrecorded warm-up samples stabilize V8 JIT tiering and one-time loading before counters are sampled.
    for (let warmupRun = 1; warmupRun <= WARMUP_RUNS; warmupRun++) {
      if (spec.kind === "coldRead" || spec.kind === "warmRead") {
        await runReadSample(spec, -warmupRun, fixtureRoot, readTool, counters);
      } else {
        await runEditSample(spec, -warmupRun, fixtureRoot, readTool, editTool, counters);
      }
    }
    const scenarioLoadStart = loadavg();
    const samples: SampleRecord[] = [];
    for (let run = 1; run <= spec.runs; run++) {
      const sample =
        spec.kind === "coldRead" || spec.kind === "warmRead"
          ? await runReadSample(spec, run, fixtureRoot, readTool, counters)
          : await runEditSample(spec, run, fixtureRoot, readTool, editTool, counters);
      samples.push(sample);
    }
    const scenarioLoadEnd = loadavg();

    const measured = samples.filter((sample) => Number.isFinite(sample.wallMs));
    const wall = summarize(measured.map((sample) => sample.wallMs));
    const cpu = summarize(measured.map((sample) => sample.cpuMs));
    const ratios = measured.map((sample) => sample.cpuMs / sample.wallMs);
    const ratio = summarize(ratios);
    const instructionValues = samples
      .map((sample) => sample.instructions)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const cycleValues = samples
      .map((sample) => sample.cycles)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const instructions = summarize(instructionValues);
    const cycles = summarize(cycleValues);
    const countersAvailable = counters.available && instructionValues.length > 0;
    const errors = samples.filter((sample) => !sample.ok).length;
    const verifiedCount = samples.filter((sample) => sample.verified).length;
    const errorMessages = samples
      .map((sample) => sample.error)
      .filter((message): message is string => message !== undefined);
    totalErrors += errors;

    const report: ScenarioReport = {
      slug: spec.slug,
      name: spec.name,
      kind: spec.kind,
      lines: spec.lines,
      runs: spec.runs,
      errors,
      verifiedCount,
      instructions,
      cycles,
      countersAvailable,
      wallMs: wall,
      cpuMs: cpu,
      cpuWallRatio: ratio,
      limiter: limiterNote(ratio.median),
      loadavg: { start: scenarioLoadStart, end: scenarioLoadEnd },
      errorMessages,
      samples,
    };
    reports.push(report);

    const fmt = (value: number): string => (Number.isFinite(value) ? value.toFixed(1) : "n/a");
    const fmtCount = (value: number): string =>
      Number.isFinite(value)
        ? Math.round(value).toLocaleString("en-US", { maximumFractionDigits: 0 })
        : "n/a";
    console.log("");
    console.log(`[${spec.name}] (${spec.lines.toLocaleString()} lines, N=${spec.runs})`);
    console.log(
      `  instructions: median=${fmtCount(instructions.median)} min=${fmtCount(instructions.min)} max=${fmtCount(instructions.max)} samples=[${instructions.values.map(fmtCount).join(", ")}]`,
    );
    console.log(
      `  cycles:       median=${fmtCount(cycles.median)} min=${fmtCount(cycles.min)} max=${fmtCount(cycles.max)} samples=[${cycles.values.map(fmtCount).join(", ")}]`,
    );
    console.log(
      `  counter backend: ${counters.backend.name} (${counters.backend.available ? "available" : "unavailable"}) - ${counters.backend.detail}`,
    );
    console.log(
      `  diagnostic wall ms (no gate): median=${fmt(wall.median)} min=${fmt(wall.min)} max=${fmt(wall.max)} samples=[${wall.values.map(fmt).join(", ")}]`,
    );
    console.log(
      `  diagnostic cpu  ms (no gate): median=${fmt(cpu.median)} min=${fmt(cpu.min)} max=${fmt(cpu.max)} samples=[${cpu.values.map(fmt).join(", ")}]`,
    );
    console.log(
      `  diagnostic cpu/wall median=${ratio.median.toFixed(2)}  limiter=${report.limiter}`,
    );
    console.log(
      `  errors=${report.errors} verified=${report.verifiedCount}/${spec.runs}`,
      `  loadavg: start=${scenarioLoadStart.map((v) => v.toFixed(2)).join(" ")} end=${scenarioLoadEnd.map((v) => v.toFixed(2)).join(" ")}`,
    );
    if (report.errorMessages.length > 0) {
      for (const message of report.errorMessages.slice(0, 5)) {
        console.log(`  ERROR: ${message}`);
      }
      if (report.errorMessages.length > 5) {
        console.log(`  ... ${report.errorMessages.length - 5} more error messages in JSON`);
      }
    }

    for (const sample of samples) {
      if (!sample.ok) {
        console.log(
          `  fail run ${sample.run}: wall=${fmt(sample.wallMs)} cpu=${fmt(sample.cpuMs)} verified=${sample.verified} error=${sample.error ?? "unknown"}`,
        );
      }
    }
  }
} finally {
  const loadEnd = loadavg();
  if (!worker) {
    console.log("");
    console.log(`loadavg end:   ${loadEnd.map((v) => v.toFixed(2)).join(" ")}`);
    console.log(`total failures across scenarios: ${totalErrors}`);
  }

  const jsonPath = flagValue(argv, "--json");
  if (jsonPath !== undefined) {
    const payload = {
      host: hostInfo,
      counterBackend: counters.backend,
      diagnostics,
      loadavg: { start: loadStart, end: loadEnd },
      runsPerScenario: 5,
      isolation: "fresh fixture path + fresh session key per run; sandboxed store from runner",
      totalErrors,
      scenarios: reports,
    };
    const { writeFile: writeJson } = await import("node:fs/promises");
    await writeJson(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    if (!worker) console.log(`json written: ${jsonPath}`);
  }
  shutdownHashStore();
  await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
  if (ownsSandbox) await rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
  if (totalErrors > 0) process.exitCode = 1;
}
