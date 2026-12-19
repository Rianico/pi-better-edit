/**
 * Runs `scripts/bench-large-edit.ts` through the real source: esbuild bundles the TS entry, node
 * executes one fresh sandboxed process per scenario with the environment from
 * `scripts/lib/sandbox-env.mjs`. Per-scenario isolation matches the baseline harness process shape:
 * each scenario gets its own store, fixture directory, session keys and V8 JIT warm-up.
 * Dev-only (tickets #405 / #410 / #426). Usage:
 * `node scripts/bench-large-edit.mjs [--json <path>] [--baseline <baseline.json>] [--only slug,slug]`.
 * `--baseline` runs the shared `scripts/compare-bench.mjs` comparison against a prior JSON report;
 * matching the comparison CLI's fail-closed policy, the run exits non-zero if any backend or
 * scenario comparison is unavailable (while still writing the requested JSON report).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { compareBenchmarks, comparisonHasUnavailable, formatComparison } from "./compare-bench.mjs";
import { sandboxEnv } from "./lib/sandbox-env.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const work = join(root, ".tmp");
await mkdir(work, { recursive: true });
const bundle = join(work, "bench-large-edit.bundle.mjs");

function argValue(flag) {
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === flag) return args[index + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function parseOnlySelection(args, scenarios) {
  let present = false;
  let value;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--only") {
      present = true;
      const next = args[index + 1];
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
  const valid = scenarios.map((scenario) => scenario.slug);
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

class BenchFailure extends Error {}

function flagPresent(flag) {
  return process.argv.slice(2).some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

const jsonOut = argValue("--json");
const baselineRequested = flagPresent("--baseline");
const baselineOut = argValue("--baseline");
const fragmentPaths = [];
let exitCode = 0;
let baselineReport;
let counterBackend = null;

const diagnostics = {
  note: "wallMs, cpuMs, cpuWallRatio and loadavg are diagnostic only; no gate depends on elapsed time",
  wallMs: "diagnostic/no gate",
  cpuMs: "diagnostic/no gate",
  cpuWallRatio: "diagnostic/no gate",
  loadavg: "diagnostic/no gate",
};

try {
  if (baselineRequested) {
    if (baselineOut === undefined || baselineOut.length === 0 || baselineOut.startsWith("--")) {
      throw new BenchFailure("bench: --baseline requires a path to a baseline benchmark JSON file");
    }
    try {
      const parsed = JSON.parse(await readFile(baselineOut, "utf-8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object");
      }
      baselineReport = parsed;
    } catch (error) {
      throw new BenchFailure(
        `bench: cannot read baseline ${baselineOut}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  await build({
    entryPoints: [join(root, "scripts/bench-large-edit.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
    external: [
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-tui",
      "typebox",
      "file-type",
      "xxhash-wasm",
      "node:ffi",
    ],
    logLevel: "warning",
  });

  const probeDir = await mkdtemp(join(tmpdir(), "pi-bench-large-probe-"));
  let scenarios;
  try {
    const listed = execFileSync(process.execPath, [bundle, "--list-scenarios"], {
      cwd: root,
      encoding: "utf-8",
      env: { ...process.env, ...sandboxEnv(probeDir) },
    });
    scenarios = JSON.parse(listed.trim());
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }

  const selection = parseOnlySelection(process.argv.slice(2), scenarios);
  if (!selection.ok) {
    console.error(
      `bench: ${selection.message}. Valid scenarios: ${scenarios.map((scenario) => scenario.slug).join(", ")}`,
    );
    exitCode = 1;
  } else {
    const only = selection.only;
    const selected = scenarios.filter((scenario) => only === undefined || only.has(scenario.slug));
    if (selected.length === 0) {
      console.error(
        `bench: scenario selection matched no scenarios. Valid scenarios: ${scenarios.map((scenario) => scenario.slug).join(", ")}`,
      );
      exitCode = 1;
    } else {
      console.log("pi-better-edit large-file benchmark (dev-only, registered read/edit tools)");
      console.log(
        `host: ${process.platform}/${process.arch}, ${availableParallelism()} logical CPUs, Node ${process.version}`,
      );
      console.log(
        "isolation: fresh process + fresh sandbox store per scenario; fresh fixture path + fresh session key per run",
      );

      const reports = [];
      for (const scenario of selected) {
        const storeDir = await mkdtemp(join(tmpdir(), "pi-bench-large-store-"));
        const fragmentPath = join(work, `.bench-large-edit-${scenario.slug}.json`);
        fragmentPaths.push(fragmentPath);
        try {
          const result = spawnSync(
            process.execPath,
            [
              bundle,
              "--worker",
              "--only",
              scenario.slug,
              "--store",
              storeDir,
              "--json",
              fragmentPath,
            ],
            {
              cwd: root,
              encoding: "utf-8",
              env: { ...process.env, ...sandboxEnv(storeDir) },
            },
          );
          if (result.stdout) process.stdout.write(result.stdout);
          if (result.stderr) process.stderr.write(result.stderr);
          if (result.error) throw result.error;
          if (result.status !== 0) {
            exitCode = result.status ?? 1;
          }
          try {
            const fragment = JSON.parse(await readFile(fragmentPath, "utf-8"));
            for (const report of fragment.scenarios) reports.push(report);
            if (fragment.counterBackend !== undefined) counterBackend = fragment.counterBackend;
          } catch {
            console.error(`bench: scenario ${scenario.slug} produced no JSON report`);
            exitCode = exitCode === 0 ? 1 : exitCode;
          }
        } finally {
          await rm(storeDir, { recursive: true, force: true });
        }
      }

      const totalErrors = reports.reduce((sum, report) => sum + report.errors, 0);
      const startLoad = reports.length > 0 ? reports[0].loadavg.start : loadavg();
      const endLoad = reports.length > 0 ? reports[reports.length - 1].loadavg.end : loadavg();
      const resolvedCounterBackend = counterBackend ?? {
        name: "unavailable",
        available: false,
        detail: "no scenario report produced counter backend metadata",
      };

      console.log("");
      console.log(
        `counter backend: ${resolvedCounterBackend.name} (${resolvedCounterBackend.available ? "available" : "unavailable"}) - ${resolvedCounterBackend.detail}`,
      );
      console.log(`loadavg end:   ${endLoad.map((value) => value.toFixed(2)).join(" ")}`);
      console.log(`total failures across scenarios: ${totalErrors}`);

      const payload = {
        host: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          cpus: availableParallelism(),
        },
        counterBackend: resolvedCounterBackend,
        diagnostics,
        loadavg: { start: startLoad, end: endLoad },
        isolation:
          "fresh process + fresh sandbox store per scenario; fresh fixture path + fresh session key per run",
        totalErrors,
        scenarios: reports,
      };
      if (jsonOut !== undefined) {
        await writeFile(jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
        console.log(`json written: ${jsonOut}`);
      }

      if (baselineReport !== undefined && baselineOut !== undefined) {
        const comparison = compareBenchmarks(baselineReport, payload);
        console.log("");
        for (const line of formatComparison(comparison, {
          baselineLabel: baselineOut,
          candidateLabel: jsonOut ?? "candidate (in-memory run)",
        })) {
          console.log(line);
        }
        if (comparisonHasUnavailable(comparison)) {
          exitCode = exitCode === 0 ? 1 : exitCode;
        }
      }

      if (totalErrors > 0) exitCode = exitCode === 0 ? 1 : exitCode;
    }
  }
} catch (error) {
  if (error instanceof BenchFailure) console.error(error.message);
  else console.error(error);
  exitCode = 1;
} finally {
  await rm(bundle, { force: true });
  for (const fragmentPath of fragmentPaths) await rm(fragmentPath, { force: true });
}

if (exitCode !== 0) process.exitCode = exitCode;
