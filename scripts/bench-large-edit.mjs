/**
 * Runs `scripts/bench-large-edit.ts` through the real source: esbuild bundles the TS entry, node
 * executes one fresh sandboxed process per scenario with the environment from
 * `scripts/lib/sandbox-env.mjs`.
 *
 * Per-scenario isolation matches the baseline harness process shape: each scenario gets its own
 * store, fixture directory, session keys and V8 JIT warm-up, so scenarios cannot bias each other.
 * Dev-only (tickets #405 / #410). Usage:
 * `node scripts/bench-large-edit.mjs [--json <path>] [--only slug,slug]`.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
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

const jsonOut = argValue("--json");
const onlyArg = argValue("--only");
const only = onlyArg === undefined ? undefined : new Set(onlyArg.split(",").filter(Boolean));
const fragmentPaths = [];
let exitCode = 0;

try {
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
    ],
    logLevel: "warning",
  });

  const listed = execFileSync(process.execPath, [bundle, "--list-scenarios"], {
    cwd: root,
    encoding: "utf-8",
  });
  const scenarios = JSON.parse(listed.trim());
  const selected = scenarios.filter((scenario) => only === undefined || only.has(scenario.slug));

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
        [bundle, "--worker", "--only", scenario.slug, "--store", storeDir, "--json", fragmentPath],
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

  console.log("");
  console.log(`loadavg end:   ${endLoad.map((value) => value.toFixed(2)).join(" ")}`);
  console.log(`total failures across scenarios: ${totalErrors}`);

  if (jsonOut !== undefined) {
    const payload = {
      host: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpus: availableParallelism(),
      },
      loadavg: { start: startLoad, end: endLoad },
      isolation:
        "fresh process + fresh sandbox store per scenario; fresh fixture path + fresh session key per run",
      totalErrors,
      scenarios: reports,
    };
    await writeFile(jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    console.log(`json written: ${jsonOut}`);
  }

  if (totalErrors > 0) exitCode = exitCode === 0 ? 1 : exitCode;
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await rm(bundle, { force: true });
  for (const fragmentPath of fragmentPaths) await rm(fragmentPath, { force: true });
}

if (exitCode !== 0) process.exitCode = exitCode;
