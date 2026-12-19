# Measuring performance correctly

This guide states how to measure `read`, `edit` and `undo` latency in `pi-better-edit`. Apply it to
development benchmarks and to any comparison of a candidate branch with a baseline.

## Principle: measure work, not elapsed time

A shared host changes wall time and process CPU time through scheduling, frequency scaling, thermal
state and cache pressure. Small changes near a millisecond threshold are then indistinguishable
from host noise. Measure deterministic work instead.

- **Primary metric:** retired CPU instructions per timed tool call (`instructions`).
- **Secondary metric:** hardware CPU cycles per timed tool call (`cycles`).
- **Diagnostic only, never a gate:** wall time, `process.cpuUsage()`, CPU/wall ratio and load
  average.

On macOS, `proc_pid_rusage(pid, RUSAGE_INFO_V4, buf)` in `/usr/lib/libproc.dylib` exposes
per-process `ri_instructions` (buffer offset `16 + 29 * 8 = 248`) and `ri_cycles` (offset
`16 + 30 * 8 = 256`). `scripts/lib/process-counters.ts` loads the symbol through Node's
`node:ffi` and returns the counter delta for each timed call. A supported backend reports
`counterBackend.available: true` and a non-empty shared backend name.

When the backend is unavailable, the comparison fails closed. Do not replace it with wall-time
thresholds. In particular, an `xctrace` CPU Counters template configured through the CLI has no PMC
events, and a Podman Linux VM without a PMU event source (`perf_event_paranoid` and no `cpu` event
source) cannot supply instruction or cycle counts.

## Procedure

1. **Choose the commits.** Use the same harness and scenario definitions for baseline and
   candidate. Build or check out the two commits on the same host; never compare results from
   different machines or containers.
2. **Run each side.** From each checkout, run:

   ```bash
   node scripts/bench-large-edit.mjs --json tmp/baseline.json
   node scripts/bench-large-edit.mjs --json tmp/candidate.json
   ```

   A single candidate run can also compare against a saved baseline:

   ```bash
   node scripts/bench-large-edit.mjs --json tmp/candidate.json --baseline tmp/baseline.json
   ```

3. **Compare the reports.**

   ```bash
   node scripts/compare-bench.mjs \
     --baseline tmp/baseline.json \
     --candidate tmp/candidate.json \
     --json tmp/comparison.json
   ```

   The benchmark runner also prints this comparison when `--baseline` is given.
4. **Check validity before reading ratios.** A comparison is available only when both reports
   have the same named, available counter backend, no duplicate scenario slugs, `runs` is a
   positive integer, `errors` is zero, `verifiedCount === runs`, `countersAvailable` is not
   false, and each metric has exactly `runs` finite samples whose median matches the reported
   median. Otherwise every affected ratio is `unavailable` and the comparison exits non-zero.

## Reading ratios and gates

The ratio is `candidate median / baseline median` for one scenario and metric.

- Ratio `> 1.05`: **regression** — find the cause and fix it before merge.
- Ratio `< 0.95`: **improvement**.
- Otherwise: **neutral**.
- Treat `instructions` as the primary result and `cycles` as the secondary result. Report both,
  with medians and min–max ranges.

Use baseline-relative ratios for gates. Wall-time and CPU-time numbers may be printed for context;
they never decide pass or fail. A real regression is recovered, not waived. A marginal result near
a former millisecond threshold is re-evaluated with instruction and cycle ratios, not excused as
noise.

## Harness isolation and verification

`scripts/bench-large-edit.mjs` bundles `scripts/bench-large-edit.ts` with esbuild and runs one
fresh sandboxed Node worker per scenario. Each scenario gets a fresh store directory. Each sample
uses a fresh fixture path and fresh session key, so leases, served state and snapshot lineage
cannot leak between samples or scenarios. The worker runs three unrecorded warm-up samples, then
`N=5` timed samples of the registered `read` and `edit` tools. It verifies edit bytes on disk and
served read rows; a run without `errors=0` and `verified=5/5` is not evidence.

## Checklist for a performance claim

- [ ] Baseline and candidate use the same harness, scenarios and host.
- [ ] Every scenario has `N >= 5`, `errors = 0`, `verifiedCount = runs`.
- [ ] Both reports expose the same available named counter backend.
- [ ] The comparison is available and reports instruction and cycle medians, ranges and ratios.
- [ ] No regression (`ratio > 1.05`) is waived; fixes are re-measured.
- [ ] Wall time, CPU time and load average appear only as diagnostic context.
- [ ] The analysis names the exact baseline commit, candidate commit and host/Node details.

See [the large-file benchmark analysis](../analysis/large-file-edit-benchmark.md) for the current
evidence and historical records.
