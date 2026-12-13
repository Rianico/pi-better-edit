#!/usr/bin/env node
/**
 * Re-measurable probe behind the served admission budget (SERVED_MAX_LINES = 200,000) in
 * `src/constants.ts`: at the live anchor width it measures the walked per-line anchor array
 * and the fixed bitset. The former spelling-memo budget component is retired (#384), so no
 * per-identity Map is retained.
 *
 * Width and alphabet are asserted against `src/hashline/alphabet.ts`, so a bump that forgets
 * this probe fails loudly. Methodology: one warmup, double-GC per reading, and a final
 * liveness touch (an untouched structure reads back as freed). Run by hand with
 * `node --expose-gc`, from the repo root.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const N = 200_000;

const WIDTH = 4;
const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const alphabetSrc = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "hashline", "alphabet.ts"),
  "utf8",
);
const liveWidth = Number(alphabetSrc.match(/export const HASH_LEN = (\d+);/)?.[1]);
const liveAlpha = alphabetSrc.match(/export const ALPHA = "([^"]+)";/)?.[1];

if (!Number.isInteger(liveWidth) || typeof liveAlpha !== "string") {
  console.error("measure-served-budget: cannot parse HASH_LEN/ALPHA from src/hashline/alphabet.ts");
  process.exitCode = 1;
} else if (liveWidth !== WIDTH || liveAlpha !== ALPHA) {
  console.error(
    `measure-served-budget: stale probe literals (probe WIDTH=${WIDTH} ALPHA[${ALPHA.length}] vs live HASH_LEN=${liveWidth} ALPHA[${liveAlpha.length}]); update the probe to the live width and re-run.`,
  );
  process.exitCode = 1;
} else {
  main();
}

function main() {
  console.log(
    `width check: HASH_LEN=${WIDTH}, alphabet=${ALPHA.length} chars (matches src/hashline/alphabet.ts)`,
  );

  const ALPHA_CODES = new Uint8Array(ALPHA.length);
  for (let i = 0; i < ALPHA.length; i++) ALPHA_CODES[i] = ALPHA.charCodeAt(i);

  function spelling(i) {
    const base = ALPHA.length;
    const d0 = ALPHA_CODES[i % base];
    i = (i / base) | 0;
    const d1 = ALPHA_CODES[i % base];
    i = (i / base) | 0;
    const d2 = ALPHA_CODES[i % base];
    i = (i / base) | 0;
    const d3 = ALPHA_CODES[i % base];
    return String.fromCharCode(d3, d2, d1, d0);
  }

  for (let i = 0; i < 20000; i++) spelling(i);

  const base = heapMB();

  const walked = Array.from({ length: N }, (_, i) => spelling(i));
  const afterWalked = heapMB();

  const bitsetMB = (Math.ceil(ALPHA.length ** WIDTH / 32) * 4) / 1048576;

  console.log(`walked anchor array (${N}): ${(afterWalked - base).toFixed(1)} MB`);
  console.log(`allocator bitset (fixed):   ${bitsetMB.toFixed(2)} MB`);
  console.log(
    `marginal total:               ${(afterWalked - base + bitsetMB).toFixed(1)} MB over the loaded text`,
  );
  console.log(
    `target: ~15 MB (200,000 lines x ~77 B/line pre-paging basis; see SERVED_MAX_LINES in src/constants.ts)`,
  );

  console.log(`(live: ${walked.length} anchors, sample ${walked[12345]})`);
}

function heapMB() {
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed / 1048576;
}
