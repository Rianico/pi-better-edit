/**
 * Ticket #389 benchmark: the exhaustion sweep, measured apart from the fill before it. `newLineAssigner`
 * is the same per-line closure the public paths use, so the fill retains one bitset, not 14.7M anchors.
 * - control: `contentOnlyHashes` over 200,000 identical lines (public near-capacity path);
 * - fill: every usable bit allocated (14,766,336), nothing retained;
 * - refusal: the one allocation after the fill — a full sweep on `f90caba`, an entry check here.
 * Run at both commits and compare `refusalMs`; `fillMs` should match. Dev-only:
 * `node scripts/bench-anchor-exhaustion.mjs`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxEnv } from "./lib/sandbox-env.mjs";
import { initHasher } from "../src/hashline/hasher";
import { contentOnlyHashes, HashIdentity, USABLE_HASH_SPACE } from "../src/hashline/hash-identity";

const CONTROL_LINES = 200_000;
const REFUSAL_SAMPLES = 3;

interface Assigner {
  newLineAssigner(): (line: string) => string;
}

const time = (run: () => void): number => {
  const start = process.hrtime.bigint();
  run();
  return Number(process.hrtime.bigint() - start) / 1e6;
};

const main = async (): Promise<void> => {
  const sandboxDir = await mkdtemp(join(tmpdir(), "pi-bench-anchor-exhaustion-"));
  Object.assign(process.env, sandboxEnv(sandboxDir));
  try {
    await run();
  } finally {
    await rm(sandboxDir, { recursive: true, force: true });
  }
};

const run = async (): Promise<void> => {
  await initHasher();

  const controlContent = Array.from({ length: CONTROL_LINES }, () => "x").join("\n");
  let controlAnchors: string[] = [];
  const controlMs = time(() => {
    controlAnchors = contentOnlyHashes(controlContent);
  });

  // SAFETY: `newLineAssigner` is private; the cast exposes the closure `lineHashesPure` itself calls.
  const identity = new HashIdentity() as unknown as Assigner;
  const assign = identity.newLineAssigner();
  const fillMs = time(() => {
    for (let i = 0; i < USABLE_HASH_SPACE; i++) assign("x");
  });

  let refusalCode = "none";
  const refusalSamples: number[] = [];
  for (let sample = 0; sample < REFUSAL_SAMPLES; sample++) {
    refusalSamples.push(
      time(() => {
        try {
          assign("x");
        } catch (error) {
          refusalCode = (error as { code?: string }).code ?? "unknown";
        }
      }),
    );
  }

  const report = {
    commit: process.env.BENCH_LABEL ?? "working-tree",
    control: {
      lines: controlAnchors.length,
      unique: new Set(controlAnchors).size,
      ms: Number(controlMs.toFixed(1)),
    },
    fill: {
      lines: USABLE_HASH_SPACE,
      ms: Number(fillMs.toFixed(1)),
      perLineNs: Number(((fillMs / USABLE_HASH_SPACE) * 1e6).toFixed(1)),
    },
    refusal: {
      code: refusalCode,
      samplesMs: refusalSamples.map((ms) => Number(ms.toFixed(3))),
      minMs: Number(Math.min(...refusalSamples).toFixed(3)),
    },
  };
  console.log(JSON.stringify(report, null, 2));
};

await main();
