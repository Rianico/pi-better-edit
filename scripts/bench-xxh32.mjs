/**
 * Runs `scripts/bench-xxh32.ts` through the real source: esbuild bundles the TS entry, node
 * executes the bundle from `.tmp/`. Dev-only. Usage: `node scripts/bench-xxh32.mjs [--json <path>]`.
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
const bundle = join(work, `bench-xxh32-${process.pid}.mjs`);
const storeDir = await mkdtemp(join(tmpdir(), "pi-bench-xxh32-store-"));

try {
  await build({
    entryPoints: [join(root, "scripts/bench-xxh32.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
    external: ["xxhash-wasm", "node:ffi"],
    logLevel: "warning",
  });
  execFileSync(process.execPath, [bundle, ...process.argv.slice(2)], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...sandboxEnv(storeDir) },
  });
} finally {
  await rm(bundle, { force: true });
  await rm(storeDir, { recursive: true, force: true });
}
