/**
 * Runs `scripts/bench-anchor-exhaustion.ts` through the real source: esbuild bundles the TS entry,
 * node runs it from `.tmp/` (gitignored, inside the repo so bare imports resolve). Dev-only
 * (ticket #389). Usage: `node scripts/bench-anchor-exhaustion.mjs`.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { sandboxEnv } from "./lib/sandbox-env.mjs";

const root = new URL("../", import.meta.url).pathname;
const work = join(root, ".tmp");
await mkdir(work, { recursive: true });
const bundle = join(work, "bench-anchor-exhaustion.mjs");
const sandboxDir = await mkdtemp(join(tmpdir(), "pi-bench-anchor-exhaustion-"));

try {
  await build({
    entryPoints: [join(root, "scripts/bench-anchor-exhaustion.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
    external: ["xxhash-wasm"],
    logLevel: "warning",
  });
  execFileSync(process.execPath, [bundle], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...sandboxEnv(sandboxDir) },
  });
} finally {
  await rm(bundle, { force: true });
  await rm(sandboxDir, { recursive: true, force: true });
}
