/**
 * Dev-only XXH32 benchmark: current fused ASCII path vs wasm `h32`, a labeled pre-fix
 * prescan-plus-closure-lane baseline, and a module-level packed-lane helper variant.
 * Corpus is this repo's own text lines from `src`, `test`, `scripts` and `docs`, split
 * into pure-ASCII and non-ASCII lines so the non-ASCII partial-hash tradeoff is measured.
 * Gates on retired instructions/cycles from `scripts/lib/process-counters.ts` (N=5,
 * medians and min-max ranges); fails closed when counters are unavailable or parity fails.
 * Wall time is diagnostic only. Usage: `node scripts/bench-xxh32.mjs [--json <path>]`.
 */
import { mkdtemp } from "node:fs/promises";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { initHasher, xxh32, xxh32Ascii } from "../src/hashline/hasher.js";
import { createProcessCounters } from "./lib/process-counters";
import { sandboxEnv } from "./lib/sandbox-env.mjs";

type HashFn = (input: string, seed: number) => number;

const P1 = 2654435761;
const P2 = 2246822519;
const P3 = 3266489917;
const P4 = 668265263;
const P5 = 374761393;

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r)) | 0;
}

function xxh32BaselineAscii(input: string, seed = 0): number {
  const len = input.length;
  for (let i = 0; i < len; i++) {
    if (input.charCodeAt(i) > 0x7f) return -1;
  }
  const lane = (offset: number): number =>
    input.charCodeAt(offset) |
    (input.charCodeAt(offset + 1) << 8) |
    (input.charCodeAt(offset + 2) << 16) |
    (input.charCodeAt(offset + 3) << 24) |
    0;
  const s = seed >>> 0;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (s + P1 + P2) | 0;
    let v2 = (s + P2) | 0;
    let v3 = s | 0;
    let v4 = (s - P1) | 0;
    const limit = len - 16;
    do {
      v1 = Math.imul(rotl32((v1 + Math.imul(lane(p), P2)) | 0, 13), P1);
      p += 4;
      v2 = Math.imul(rotl32((v2 + Math.imul(lane(p), P2)) | 0, 13), P1);
      p += 4;
      v3 = Math.imul(rotl32((v3 + Math.imul(lane(p), P2)) | 0, 13), P1);
      p += 4;
      v4 = Math.imul(rotl32((v4 + Math.imul(lane(p), P2)) | 0, 13), P1);
      p += 4;
    } while (p <= limit);
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) | 0;
  } else {
    h = (s + P5) | 0;
  }
  h = (h + len) | 0;
  while (p + 4 <= len) {
    h = Math.imul(rotl32((h + Math.imul(lane(p), P3)) | 0, 17), P4);
    p += 4;
  }
  while (p < len) {
    h = Math.imul(rotl32((h + Math.imul(input.charCodeAt(p), P5)) | 0, 11), P1);
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, P2);
  h ^= h >>> 13;
  h = Math.imul(h, P3);
  h ^= h >>> 16;
  return h >>> 0;
}

function packedAsciiLane(input: string, offset: number): number {
  const a = input.charCodeAt(offset);
  const b = input.charCodeAt(offset + 1);
  const c = input.charCodeAt(offset + 2);
  const d = input.charCodeAt(offset + 3);
  if ((a | b | c | d) > 0x7f) return -1;
  return a | (b << 8) | (c << 16) | (d << 24);
}

function xxh32HelperAscii(input: string, seed = 0): number {
  const len = input.length;
  const s = seed >>> 0;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (s + P1 + P2) | 0;
    let v2 = (s + P2) | 0;
    let v3 = s | 0;
    let v4 = (s - P1) | 0;
    const limit = len - 16;
    do {
      const lane1 = packedAsciiLane(input, p);
      if (lane1 < 0) return -1;
      v1 = Math.imul(rotl32((v1 + Math.imul(lane1, P2)) | 0, 13), P1);
      p += 4;
      const lane2 = packedAsciiLane(input, p);
      if (lane2 < 0) return -1;
      v2 = Math.imul(rotl32((v2 + Math.imul(lane2, P2)) | 0, 13), P1);
      p += 4;
      const lane3 = packedAsciiLane(input, p);
      if (lane3 < 0) return -1;
      v3 = Math.imul(rotl32((v3 + Math.imul(lane3, P2)) | 0, 13), P1);
      p += 4;
      const lane4 = packedAsciiLane(input, p);
      if (lane4 < 0) return -1;
      v4 = Math.imul(rotl32((v4 + Math.imul(lane4, P2)) | 0, 13), P1);
      p += 4;
    } while (p <= limit);
    h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) | 0;
  } else {
    h = (s + P5) | 0;
  }
  h = (h + len) | 0;
  while (p + 4 <= len) {
    const lane = packedAsciiLane(input, p);
    if (lane < 0) return -1;
    h = Math.imul(rotl32((h + Math.imul(lane, P3)) | 0, 17), P4);
    p += 4;
  }
  while (p < len) {
    const c = input.charCodeAt(p);
    if (c > 0x7f) return -1;
    h = Math.imul(rotl32((h + Math.imul(c, P5)) | 0, 11), P1);
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, P2);
  h ^= h >>> 13;
  h = Math.imul(h, P3);
  h ^= h >>> 16;
  return h >>> 0;
}

const ROOT = join(import.meta.dirname, "..");
const CORPUS_ROOTS = ["src", "test", "scripts", "docs"];
const CORPUS_EXTS = [".ts", ".mjs", ".md", ".json"];
const SAMPLES = 5;
const REPEATS = 4;
const WARMUP_RUNS = 3;

function collectLines(): { ascii: string[]; nonAscii: string[]; files: number } {
  const ascii: string[] = [];
  const nonAscii: string[] = [];
  let files = 0;
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(path);
      } else if (CORPUS_EXTS.some((ext) => entry.name.endsWith(ext))) {
        files += 1;
        for (const raw of readFileSync(path, "utf-8").split("\n")) {
          const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
          let pure = true;
          for (let i = 0; i < line.length; i++) {
            if (line.charCodeAt(i) > 0x7f) {
              pure = false;
              break;
            }
          }
          if (pure) ascii.push(line);
          else nonAscii.push(line);
        }
      }
    }
  };
  for (const root of CORPUS_ROOTS) walk(join(ROOT, root));
  return { ascii, nonAscii, files };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function range(values: number[]): string {
  return `${Math.min(...values).toLocaleString("en-US")}-${Math.max(...values).toLocaleString("en-US")}`;
}

function fmt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function ratio(candidate: number, baseline: number): string {
  return (candidate / baseline).toFixed(4);
}

const counters = createProcessCounters();
console.log("pi-better-edit xxh32 benchmark (dev-only, retired-instruction/cycle counters)");
console.log(
  `host: ${process.platform}/${process.arch}, ${availableParallelism()} logical CPUs, Node ${process.version}, loadavg ${loadavg()
    .map((v) => v.toFixed(2))
    .join(" ")}`,
);
console.log(
  `counter backend: ${counters.backend.name} (${counters.backend.available ? "available" : "unavailable"}) - ${counters.backend.detail}`,
);
if (!counters.available) {
  console.error("bench-xxh32: counter backend unavailable; failing closed without timing");
  process.exit(1);
}

const ownsSandbox = !("PI_BETTER_EDIT_CONFIG_DIR" in process.env);
if (ownsSandbox) {
  const sandboxDir = await mkdtemp(join(tmpdir(), "pi-bench-xxh32-"));
  Object.assign(process.env, sandboxEnv(sandboxDir));
  process.on("exit", () => rmSync(sandboxDir, { recursive: true, force: true }));
}
const hasher = await initHasher();
const wasm32: HashFn = (input, seed) => hasher.h32(input, seed) >>> 0;
const variants: Array<{ name: string; run: HashFn }> = [
  { name: "wasm", run: wasm32 },
  {
    name: "baseline-prescan",
    run: (input, seed) => {
      const ascii = xxh32BaselineAscii(input, seed);
      return ascii >= 0 ? ascii : wasm32(input, seed);
    },
  },
  { name: "current", run: (input, seed) => xxh32(input, seed) },
  {
    name: "helper-lane",
    run: (input, seed) => {
      const ascii = xxh32HelperAscii(input, seed);
      return ascii >= 0 ? ascii : wasm32(input, seed);
    },
  },
];

const corpus = collectLines();
const corpora: Array<{ name: string; lines: string[] }> = [
  { name: "ascii", lines: corpus.ascii },
  { name: "non-ascii", lines: corpus.nonAscii },
];
console.log(
  `corpus: ${corpus.files} files under ${CORPUS_ROOTS.join(", ")}, ascii=${corpus.ascii.length} lines, non-ascii=${corpus.nonAscii.length} lines, repeats/sample=${REPEATS}, warmupRuns=${WARMUP_RUNS}, samples=${SAMPLES}`,
);

function parityFail(message: string): never {
  console.error(`bench-xxh32: parity verification failed before timing: ${message}`);
  process.exit(1);
}

for (const { name, lines } of corpora) {
  const probeSeeds = [0, 1, 0xffffffff];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const seeds = i < 256 ? probeSeeds : [0];
    for (const seed of seeds) {
      const expected = wasm32(line, seed);
      const baseline = xxh32BaselineAscii(line, seed);
      if (baseline >= 0 && baseline !== expected) {
        parityFail(`baseline ${name}[${i}] seed=${seed}`);
      }
      if (xxh32(line, seed) !== expected) parityFail(`current ${name}[${i}] seed=${seed}`);
      const helper = xxh32HelperAscii(line, seed);
      if (name === "ascii" && helper !== expected) parityFail(`helper ${name}[${i}] seed=${seed}`);
      if (name === "non-ascii" && helper !== -1) parityFail(`helper ${name}[${i}] seed=${seed}`);
      const pureAtSeed = xxh32Ascii(line, seed);
      if (name === "ascii" && pureAtSeed !== expected) {
        parityFail(`current-ascii ${name}[${i}] seed=${seed}`);
      }
      if (name === "non-ascii" && pureAtSeed !== -1) {
        parityFail(`current-ascii ${name}[${i}] seed=${seed} expected -1`);
      }
    }
  }
}
console.log(
  "parity: verified against wasm h32 (seed 0 all lines; seeds 1/0xffffffff first 256/corpus)",
);

let sink = 0;
const reportCorpora: unknown[] = [];
let anyUnavailable = false;

for (const { name, lines } of corpora) {
  const perVariant = new Map<string, { ins: number[]; cyc: number[]; wall: number[] }>();
  for (const variant of variants) perVariant.set(variant.name, { ins: [], cyc: [], wall: [] });
  // Ref: https://github.com/Rianico/pi-better-edit/issues/426 — 3 unrecorded warm-up passes stabilize V8 JIT tiering on a loaded host.
  for (let warmup = 0; warmup < WARMUP_RUNS; warmup++) {
    for (const variant of variants) {
      for (const line of lines) sink ^= variant.run(line, 0);
    }
  }
  for (let sample = 0; sample < SAMPLES; sample++) {
    const order = [
      ...variants.slice(sample % variants.length),
      ...variants.slice(0, sample % variants.length),
    ];
    for (const variant of order) {
      const before = counters.snapshot();
      const started = performance.now();
      for (let r = 0; r < REPEATS; r++) {
        for (const line of lines) sink ^= variant.run(line, 0);
      }
      const wall = performance.now() - started;
      const delta = counters.diff(before, counters.snapshot());
      const bucket = perVariant.get(variant.name);
      if (bucket === undefined || delta.instructions === null || delta.cycles === null) {
        anyUnavailable = true;
        continue;
      }
      bucket.ins.push(delta.instructions);
      bucket.cyc.push(delta.cycles);
      bucket.wall.push(wall);
    }
  }
  const wasmIns = median(perVariant.get("wasm")?.ins ?? []);
  const baseIns = median(perVariant.get("baseline-prescan")?.ins ?? []);
  const wasmCyc = median(perVariant.get("wasm")?.cyc ?? []);
  const baseCyc = median(perVariant.get("baseline-prescan")?.cyc ?? []);
  console.log(`[${name}] lines=${lines.length} (instructions primary, cycles secondary)`);
  const rows = [];
  for (const variant of variants) {
    const bucket = perVariant.get(variant.name);
    if (bucket === undefined || bucket.ins.length !== SAMPLES || bucket.cyc.length !== SAMPLES) {
      anyUnavailable = true;
      console.log(`  ${variant.name}: unavailable (samples=${bucket?.ins.length ?? 0}/${SAMPLES})`);
      rows.push({ name: variant.name, unavailable: true });
      continue;
    }
    const insMed = median(bucket.ins);
    const cycMed = median(bucket.cyc);
    console.log(
      `  ${variant.name}: instructions median=${fmt(insMed)} range=${range(bucket.ins)} vs-wasm=${ratio(insMed, wasmIns)} vs-baseline-prescan=${ratio(insMed, baseIns)} | cycles median=${fmt(cycMed)} range=${range(bucket.cyc)} vs-wasm=${ratio(cycMed, wasmCyc)} vs-baseline-prescan=${ratio(cycMed, baseCyc)} | wallMs median=${median(bucket.wall).toFixed(1)} (diagnostic)`,
    );
    rows.push({
      name: variant.name,
      instructions: {
        median: insMed,
        min: Math.min(...bucket.ins),
        max: Math.max(...bucket.ins),
        values: bucket.ins,
      },
      cycles: {
        median: cycMed,
        min: Math.min(...bucket.cyc),
        max: Math.max(...bucket.cyc),
        values: bucket.cyc,
      },
      wallMsMedianDiagnostic: median(bucket.wall),
      vsWasmInstructions: insMed / wasmIns,
      vsBaselineInstructions: insMed / baseIns,
      vsWasmCycles: cycMed / wasmCyc,
      vsBaselineCycles: cycMed / baseCyc,
    });
  }
  reportCorpora.push({ name, lines: lines.length, variants: rows });
}

const nonAsciiRows = reportCorpora.find((c) => (c as { name: string }).name === "non-ascii") as
  | { variants: Array<Record<string, unknown>> }
  | undefined;
const currentRow = nonAsciiRows?.variants.find((v) => v.name === "current");
console.log(
  `note: non-ascii tradeoff current vs baseline-prescan: instructions ratio=${String(currentRow?.vsBaselineInstructions ?? "unavailable")}, cycles ratio=${String(currentRow?.vsBaselineCycles ?? "unavailable")} (baseline-prescan instructions ratio 1.0000), so the fused check pays partial hash work before the wasm fallback on non-ASCII lines and the ascii gain does not transfer there.`,
);
console.log(`sink=${sink}`);

const jsonArg = process.argv.indexOf("--json");
const jsonPath =
  jsonArg >= 0
    ? process.argv[jsonArg + 1]
    : process.argv.find((a) => a.startsWith("--json="))?.slice(7);
if (jsonPath !== undefined && jsonPath.length > 0) {
  writeFileSync(
    jsonPath,
    `${JSON.stringify(
      {
        host: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          cpus: availableParallelism(),
          loadavg: loadavg(),
        },
        counterBackend: counters.backend,
        samples: SAMPLES,
        repeatsPerSample: REPEATS,
        warmupRuns: WARMUP_RUNS,
        corpusFiles: corpus.files,
        corpora: reportCorpora,
        sink,
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
  console.log(`json written: ${jsonPath}`);
}

if (anyUnavailable) {
  console.error("bench-xxh32: counter comparison unavailable; failing closed");
  process.exit(1);
}
