#!/usr/bin/env node
/**
/**
 * Model-check the TLA+ spec in `formal/` with TLC.
 *
 * A `bug-` config flips one counterfactual defect into the model and must fail
 * the invariant named in EXPECT; every other config must pass, which is what
 * makes each checked invariant non-vacuous.
 *
 * Needs a JVM and `tla2tools.jar` (env `TLA2TOOLS_JAR`, else `~/.cache/tla2tools/`).
 * Missing either skips locally; `TLA_REQUIRE=1` fails instead (CI, #398).
 * Ref: formal/README.md
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const formalDir = join(repoRoot, "formal");
const spec = join(formalDir, "LineIdentityMVCC.tla");

/** Every config and its expected invariant verdict. */
const EXPECT = new Map([
  ["identity", { pass: true }],
  ["diff-grant", { pass: true }],
  ["diff-grant-full", { pass: true }],
  ["gc", { pass: true }],
  ["undo", { pass: true }],
  ["full", { pass: true }],
  ["bug-fallback", { pass: false, invariant: "NoViolations" }],
  ["bug-vacuum", { pass: false, invariant: "LeasesRetainSnapshot" }],
  ["bug-undo", { pass: false, invariant: "NoViolations" }],
  ["bug-retire", { pass: false, invariant: "SyncedLeasesNameLiveLines" }],
]);

const PASS_MARK = "Model checking completed. No error has been found.";
const VIOLATED = /Invariant (\w+) is violated/u;

function findJar() {
  const candidates = [
    process.env.TLA2TOOLS_JAR,
    join(homedir(), ".cache", "tla2tools", "tla2tools.jar"),
    "/opt/homebrew/opt/tlaplus/libexec/tla2tools.jar",
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  return candidates.find((candidate) => existsSync(candidate));
}

function fail(message) {
  console.error(`check-tla: ${message}`);
  process.exitCode = 1;
}

function runConfig(name, jar, java) {
  const config = join(formalDir, `LineIdentityMVCC.${name}.cfg`);
  if (!existsSync(config)) {
    fail(`${name}: missing ${config}`);
    return;
  }
  const metadir = mkdtempSync(join(tmpdir(), `tlc-${name}-`));
  try {
    const result = spawnSync(
      java,
      [
        "-XX:+UseParallelGC",
        "-cp",
        jar,
        "tlc2.TLC",
        "-config",
        config,
        spec,
        "-metadir",
        metadir,
        "-workers",
        "auto",
        "-deadlock",
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const expected = EXPECT.get(name);
    const violation = VIOLATED.exec(output);
    const breakdown = [...output.matchAll(/([\d,]+) distinct states found/gu)];
    const states = breakdown.at(-1)?.[1]?.replaceAll(",", "") ?? "?";

    if (output.includes("TLC threw an unexpected exception")) {
      fail(`${name}: TLC crashed\n${output.slice(-2000)}`);
      return;
    }
    if (expected.pass) {
      if (!output.includes(PASS_MARK)) {
        fail(`${name}: expected PASS, got\n${output.slice(-1500)}`);
        return;
      }
      console.log(`ok   ${name}: no error (${states} distinct states)`);
      return;
    }
    if (violation === null) {
      fail(`${name}: expected ${expected.invariant} to be violated, nothing was`);
      return;
    }
    if (violation[1] !== expected.invariant) {
      fail(`${name}: expected ${expected.invariant}, got ${violation[1]}`);
      return;
    }
    console.log(`ok   ${name}: ${violation[1]} violated as designed (${states} distinct states)`);
  } finally {
    rmSync(metadir, { recursive: true, force: true });
  }
}

const requireRun = process.env.TLA_REQUIRE === "1";
const jar = findJar();
if (jar === undefined) {
  const missing = "no tla2tools.jar; set TLA2TOOLS_JAR or fetch to ~/.cache/tla2tools";
  if (requireRun) fail(missing);
  else console.log(`check-tla: skipped (${missing})`);
  process.exit(requireRun ? 1 : 0);
}
const java = ["java"].concat(process.env.JAVA_HOME === undefined ? [] : []);
const javaProbe = spawnSync("java", ["-version"], { encoding: "utf8" });
if (javaProbe.error !== undefined) {
  const missing = "no `java` on PATH";
  if (requireRun) {
    fail(`${missing} (TLA_REQUIRE=1)`);
    process.exit(1);
  }
  console.log(`check-tla: skipped (${missing})`);
  process.exit(0);
}

const configs = readdirSync(formalDir)
  .filter((entry) => entry.startsWith("LineIdentityMVCC.") && entry.endsWith(".cfg"))
  .map((entry) => entry.slice("LineIdentityMVCC.".length, -".cfg".length))
  .sort();
const unknown = configs.filter((name) => !EXPECT.has(name));
if (unknown.length > 0) {
  fail(`config(s) without an expected verdict: ${unknown.join(", ")}`);
} else {
  for (const name of configs) runConfig(name, jar, java[0]);
}
console.log(
  process.exitCode === 1
    ? "check-tla: FAILED"
    : "check-tla: all configs match their expected verdict",
);
