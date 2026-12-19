# Large-file edit benchmark and remaining-bottleneck attribution

> **Gating status (2026-12-19):** wall-time / process-CPU milliseconds and load-average gates below are retired for gating and retained only as historical diagnostic records (superseded by tickets #426/#428 and the deterministic retired-instruction/cycle counter method). No wall-ms field in this document is an active gate or pass/fail claim.

## Deterministic counter benchmark (#426–#428, 2026-12-19)

> **How to measure correctly:** follow the [performance measurement guide](../reference/performance-measurement.md) — retired instructions primary, cycles secondary, baseline-relative ratios, and wall/CPU/loadavg as diagnostics only.

### Measurement method and backend

- **Primary/secondary metrics:** retired instructions (primary) and hardware cycles (secondary) from macOS `proc_pid_rusage(pid, RUSAGE_INFO_V4, buf)` in `/usr/lib/libproc.dylib`, loaded dynamically through experimental `node:ffi` (`createRequire`, no `any`). FFI signature `{ arguments: ["int32","int32","pointer"], return: "int32" }`, return value checked `=== 0`; reusable 512-byte `Buffer`; `ri_instructions` at offset `16 + 29*8 = 248`, `ri_cycles` at offset `16 + 30*8 = 256` (16-byte UUID + 29 preceding `uint64`), read as little-endian `BigUInt64LE`. Backend name: `darwin-proc_pid_rusage-v4-node-ffi`. Non-darwin / unsupported Node degrades to `unavailable` without crashing; tests skip cleanly there.
- **Instrumentation:** `scripts/bench-large-edit.ts` snapshots counters around every timed registered-tool `read`/`edit` call, records per-sample `{ instructions, cycles }`, and per-scenario `median/min/max/values` for both metrics plus `counterBackend` metadata. Three unrecorded warm-up samples per scenario stabilize V8 JIT tiering and one-time loading before the N=5 timed samples (each warm-up/timed sample still uses a fresh fixture path + fresh session key; fresh worker process + sandboxed store per scenario). Wall ms, process CPU, CPU/wall and loadavg are recorded as diagnostic context only and are never thresholds.
- **Baseline-relative gates:** `scripts/compare-bench.mjs --baseline <baseline.json> --candidate <candidate.json> [--json <out>]` (also `scripts/bench-large-edit.mjs --baseline <baseline.json>`) computes candidate/baseline ratios per scenario; instructions are primary, cycles secondary. Ratio `> 1.05` is flagged `regression`, `< 0.95` `improvement`, otherwise `neutral`. Migration/old ms thresholds from #419–#424 are withdrawn as gates and retained only in the historical sections below.
- **Host/context:** Apple M1 Pro, macOS 15.1.1, Node v26.14.0; all six commits measured sequentially on the same host; loadavg stayed roughly 4.9–6.8 (diagnostic only). Every run used backend `darwin-proc_pid_rusage-v4-node-ffi` (`available=true`), N=5 timed samples per scenario, `errors=0`, `verified=5/5`, and 5 finite samples for both counters.

### Final HEAD (`94913f6`) vs baseline (`adbf45c`)

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 576,969,735 (510,823,809–624,678,085) | 0.2960 (improvement) | 149,423,723 (135,711,142–179,877,954) | 0.2762 (improvement) |
| `drift-30k` | 1,140,751,975 (1,067,393,525–1,501,703,569) | 0.3424 (improvement) | 327,774,280 (293,636,119–510,032,094) | 0.3584 (improvement) |
| `edit-3k` | 73,612,948 (70,791,468–126,100,260) | 0.3453 (improvement) | 29,843,739 (25,129,185–46,611,892) | 0.4737 (improvement) |
| `edit-100k` | 1,879,266,505 (1,816,481,607–2,045,776,047) | 0.2670 (improvement) | 506,261,752 (483,182,532–547,511,284) | 0.2496 (improvement) |
| `batch-30k` | 762,767,546 (727,678,545–808,347,041) | 0.2369 (improvement) | 192,389,990 (175,132,779–214,125,200) | 0.2084 (improvement) |
| `cold-read-30k` | 551,719,063 (428,971,378–727,295,279) | 0.5221 (improvement) | 158,294,762 (118,110,559–238,116,686) | 0.5727 (improvement) |
| `warm-read-30k` | 243,980,306 (226,564,405–280,107,022) | 0.6456 (improvement) | 72,051,024 (62,847,736–86,959,607) | 0.7282 (improvement) |

All seven scenarios improve on both deterministic metrics at final HEAD; no instruction ratio exceeds baseline (max 0.6456 warm-read; cold-read 0.5221), and no scenario has unexplained >5% instruction regression.

### Per-commit instruction/cycle evidence (all scenarios, N=5, errors=0, verified=5/5)

Ratios are candidate median / baseline median; ranges are min–max over the 5 timed samples.

#### baseline (adbf45c)

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 1,948,930,791 (1,866,963,986–2,442,656,014) | 1.0000 (neutral) | 540,998,778 (496,944,462–714,080,350) | 1.0000 (neutral) |
| `drift-30k` | 3,331,444,862 (3,247,102,396–3,945,317,844) | 1.0000 (neutral) | 914,542,077 (867,032,602–1,110,750,166) | 1.0000 (neutral) |
| `edit-3k` | 213,178,768 (194,916,635–257,739,443) | 1.0000 (neutral) | 62,999,874 (52,081,078–75,240,636) | 1.0000 (neutral) |
| `edit-100k` | 7,038,882,818 (6,967,887,275–7,186,096,722) | 1.0000 (neutral) | 2,028,179,542 (1,964,479,878–2,217,463,437) | 1.0000 (neutral) |
| `batch-30k` | 3,219,234,172 (3,103,146,031–4,345,672,470) | 1.0000 (neutral) | 922,959,748 (874,647,647–1,380,678,310) | 1.0000 (neutral) |
| `cold-read-30k` | 1,056,664,485 (980,937,274–1,131,453,279) | 1.0000 (neutral) | 276,423,380 (236,974,603–304,578,490) | 1.0000 (neutral) |
| `warm-read-30k` | 377,906,966 (371,891,808–398,261,032) | 1.0000 (neutral) | 98,941,582 (94,799,547–106,191,610) | 1.0000 (neutral) |

#### #420 f8f92a3

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 1,281,787,035 (1,269,425,182–1,374,412,579) | 0.6577 (improvement) | 369,007,451 (367,375,861–399,412,195) | 0.6821 (improvement) |
| `drift-30k` | 2,040,542,472 (1,898,051,243–2,602,474,979) | 0.6125 (improvement) | 604,935,238 (537,911,181–787,189,160) | 0.6615 (improvement) |
| `edit-3k` | 187,014,161 (146,129,057–199,753,711) | 0.8773 (improvement) | 60,095,766 (47,044,907–67,926,996) | 0.9539 (neutral) |
| `edit-100k` | 4,776,295,230 (4,511,032,084–5,590,411,444) | 0.6786 (improvement) | 1,485,174,616 (1,392,433,691–1,836,992,276) | 0.7323 (improvement) |
| `batch-30k` | 2,456,305,820 (2,423,963,380–3,147,024,967) | 0.7630 (improvement) | 784,222,608 (755,250,804–1,027,819,399) | 0.8497 (improvement) |
| `cold-read-30k` | 612,131,745 (538,490,738–728,288,201) | 0.5793 (improvement) | 159,134,918 (138,414,566–211,208,500) | 0.5757 (improvement) |
| `warm-read-30k` | 437,666,375 (433,250,045–482,751,187) | 1.1581 (regression) | 122,934,020 (114,395,879–135,134,480) | 1.2425 (regression) |

#### #421 306bec1

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 883,120,143 (781,166,007–924,596,740) | 0.4531 (improvement) | 221,423,904 (193,211,039–240,395,133) | 0.4093 (improvement) |
| `drift-30k` | 1,637,927,760 (1,510,575,823–2,089,609,471) | 0.4917 (improvement) | 447,022,366 (405,737,443–608,539,198) | 0.4888 (improvement) |
| `edit-3k` | 135,880,579 (102,991,700–177,875,088) | 0.6374 (improvement) | 44,735,929 (33,414,668–61,069,977) | 0.7101 (improvement) |
| `edit-100k` | 3,053,001,245 (2,901,552,236–3,286,170,060) | 0.4337 (improvement) | 762,088,952 (737,040,075–1,000,840,991) | 0.3758 (improvement) |
| `batch-30k` | 1,129,254,928 (1,047,455,235–1,511,257,568) | 0.3508 (improvement) | 285,065,149 (258,327,372–510,739,988) | 0.3089 (improvement) |
| `cold-read-30k` | 626,622,912 (586,319,847–751,982,415) | 0.5930 (improvement) | 183,070,883 (161,632,307–218,011,032) | 0.6623 (improvement) |
| `warm-read-30k` | 457,338,192 (406,897,007–506,902,791) | 1.2102 (regression) | 134,152,267 (111,539,029–153,255,939) | 1.3559 (regression) |

#### #422 0e7b833

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 796,524,430 (725,092,287–958,491,256) | 0.4087 (improvement) | 201,295,133 (181,531,144–256,388,501) | 0.3721 (improvement) |
| `drift-30k` | 1,568,035,176 (1,357,091,977–1,955,035,085) | 0.4707 (improvement) | 426,607,694 (363,302,973–648,994,456) | 0.4665 (improvement) |
| `edit-3k` | 114,096,143 (95,316,094–181,457,553) | 0.5352 (improvement) | 38,154,145 (34,783,306–64,787,095) | 0.6056 (improvement) |
| `edit-100k` | 2,764,785,436 (2,504,805,222–3,045,690,234) | 0.3928 (improvement) | 716,107,058 (659,371,105–869,292,358) | 0.3531 (improvement) |
| `batch-30k` | 986,390,301 (877,608,250–1,014,221,094) | 0.3064 (improvement) | 244,545,693 (211,815,429–263,613,609) | 0.2650 (improvement) |
| `cold-read-30k` | 592,155,142 (489,515,383–709,807,223) | 0.5604 (improvement) | 166,021,088 (128,551,181–211,266,508) | 0.6006 (improvement) |
| `warm-read-30k` | 457,163,848 (418,890,521–498,010,736) | 1.2097 (regression) | 131,897,880 (112,659,013–145,702,355) | 1.3331 (regression) |

#### #423 63c7450

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 549,304,089 (481,682,785–586,653,910) | 0.2818 (improvement) | 141,607,057 (124,633,188–159,275,502) | 0.2618 (improvement) |
| `drift-30k` | 1,145,859,916 (1,066,935,572–1,542,514,223) | 0.3440 (improvement) | 327,450,373 (300,839,958–529,400,602) | 0.3580 (improvement) |
| `edit-3k` | 70,626,286 (67,709,714–124,873,156) | 0.3313 (improvement) | 26,067,010 (25,109,567–46,847,946) | 0.4138 (improvement) |
| `edit-100k` | 1,767,577,337 (1,670,788,766–1,981,681,561) | 0.2511 (improvement) | 493,022,311 (455,641,338–530,063,370) | 0.2431 (improvement) |
| `batch-30k` | 723,661,138 (704,288,054–795,485,075) | 0.2248 (improvement) | 178,759,112 (175,005,847–203,676,979) | 0.1937 (improvement) |
| `cold-read-30k` | 526,789,790 (447,729,717–677,858,001) | 0.4985 (improvement) | 151,717,557 (130,438,811–206,886,135) | 0.5489 (improvement) |
| `warm-read-30k` | 394,839,390 (387,543,102–450,464,853) | 1.0448 (neutral) | 132,972,816 (111,717,470–139,941,888) | 1.3440 (regression) |

#### final HEAD 94913f6

| Scenario | Instructions median (min–max) | Instr ratio | Cycles median (min–max) | Cycle ratio |
|---|---:|---:|---:|---:|
| `clean-30k` | 576,969,735 (510,823,809–624,678,085) | 0.2960 (improvement) | 149,423,723 (135,711,142–179,877,954) | 0.2762 (improvement) |
| `drift-30k` | 1,140,751,975 (1,067,393,525–1,501,703,569) | 0.3424 (improvement) | 327,774,280 (293,636,119–510,032,094) | 0.3584 (improvement) |
| `edit-3k` | 73,612,948 (70,791,468–126,100,260) | 0.3453 (improvement) | 29,843,739 (25,129,185–46,611,892) | 0.4737 (improvement) |
| `edit-100k` | 1,879,266,505 (1,816,481,607–2,045,776,047) | 0.2670 (improvement) | 506,261,752 (483,182,532–547,511,284) | 0.2496 (improvement) |
| `batch-30k` | 762,767,546 (727,678,545–808,347,041) | 0.2369 (improvement) | 192,389,990 (175,132,779–214,125,200) | 0.2084 (improvement) |
| `cold-read-30k` | 551,719,063 (428,971,378–727,295,279) | 0.5221 (improvement) | 158,294,762 (118,110,559–238,116,686) | 0.5727 (improvement) |
| `warm-read-30k` | 243,980,306 (226,564,405–280,107,022) | 0.6456 (improvement) | 72,051,024 (62,847,736–86,959,607) | 0.7282 (improvement) |

### Findings, warm-read recovery, and revised stop/go

- **Warm-read regression recovered (#427):** pre/post fix A/B at the same host/method: pre-fix HEAD was 425,567,958 instructions vs baseline 377,991,950 (ratio **1.1259**, cycles 129,256,373 vs 106,634,367 = 1.2121); fixed HEAD measured 248,232,268 vs baseline 375,948,957 (ratio **0.6603**, cycles 75,250,186 vs 100,653,612 = 0.7476). The #428 final-run table above is a separate later run at source `94913f6` (243,980,306 / 0.6456 instructions; 72,051,024 / 0.7282 cycles). Instruction/cycle ratios vs baseline by slice were #420 1.1581/1.2425, #421 1.2102/1.3559, #422 1.2097/1.3331, #423 1.0448/1.3440, and final `94913f6` **0.6456/0.7282** (both improvements). Root cause on the stat-adoption path was repeated full-blob validation, per-line range decoding of the 2000-line served window, full active-id materialization, and rewriting an identical active lease set. The fix validates lineage once per adoption transaction, decodes targeted lines in a single pass, scans active ids without unnecessary allocation, and refreshes timestamps in place when the active lease set is exactly unchanged; stat adoption, lease retirement, mirror writes, preview/no-persist isolation and fail-closed validation are preserved with focused tests. Follow-up hardening binds validated lineage to the snapshot identity and makes invalid/missing lineage return `false` from `adoptStatSnapshotFor` so the caller heals via content-hash materialization. Post-remediation recheck (same harness, N=5, errors=0, verified 5/5): baseline 386,275,167 → fixed 252,459,402 instructions (ratio **0.6536**) and cycles 107,392,881 → 68,141,325 (ratio **0.6345**); warm-read recovery is unaffected by the hardening.
- **Cold-read accepted on deterministic evidence:** final `cold-read-30k` instruction ratio 0.5221 and cycle ratio 0.5727 (both improvement); the previous wall-time cold stability debate is superseded because wall milliseconds are no longer a gate.
- **Intermediate slices:** #420–#422 show warm-read instruction regressions >1.05; #423 resolves instruction ratio to neutral 1.0448 while cycles remain 1.3440 regression; final HEAD resolves both. Every other scenario at every slice is an instruction/cycle improvement (or edit-3k cycles neutral 0.9539 at #420). Final vs #423 movement is small/noise-level and all remain improvements vs baseline.
- **WASM conditional rule remains OPEN/deferred:** the old wall-ms condition (clean >60 ms / drift >90 ms / 100k >250 ms) is retired with the wall-time gates, and in particular the prior wall-profile condition (b) derivation (59–62% pure-compute share) is superseded evidence and has **not** been re-measured under deterministic instruction/cycle counters. The deterministic tables show all seven scenarios improve vs baseline (instruction ratios 0.2369–0.6456; cycle ratios 0.2084–0.7282); that establishes baseline-relative improvement only, not an absolute compute-share target. The batched-WASM conditional follow-up therefore remains OPEN/deferred pending a deterministic-counter compute-share/profile re-derivation; no WASM/native code is added on this branch.
- **Conditional single-commit drift:** remains not triggered; wall-based trigger is retired with the other milliseconds gates and not pursued.
- **Revised stop/go:** **STOP after #428.** All deterministic baseline-relative goals are met (every scenario instruction and cycle ratio <1; warm-read regression fixed; no >5% instruction regression); wall-ms gates and the #424 human-waiver items for cold-read stability and warm-read regression are superseded/closed by deterministic evidence and the #427 fix. The WASM conditional follow-up remains OPEN/deferred (condition (b) not re-measured under deterministic counters). No PR created; branch remains for human gate.
- **Remaining non-blocking follow-ups:** resolved on this branch — the vacuum record-size constant imports `SNAPSHOT_LINEAGE_BYTES_PER_LINE`, cross-checks `length(lineage)` against `line_count *` that constant (diagnosing mismatches while still pricing actual bytes), dead `loadAnchorHomes` and the `1 AS is_null` column are removed, and the `withIdentity` `usedBits`/`usedMaxIndex` drop constraint is documented; the skipped non-empty lease-grant wrapper now writes a diagnostic; `compare-bench` checks duplicate slugs, median/sample agreement, named backends, sanitized paths/errors and fail-closed JSON behavior; and the benchmark redacts temp paths from published errors. `adoptStatSnapshotFor` invalid/missing-lineage handling is fixed (returns `false`/rolls back, healing via content-hash path).

---

## Historical #405/#410 wall-time record (superseded for gating; diagnostic history only)

Date: 2026-12-17. Scope: reproducible dev-only large-file benchmark and attribution for tickets #405 and #410, measured at commit `5f65d78` (#409) with the harness committed at `a64a7a5`.

## Verdict

All seven required scenarios pass with `errors=0` and `verified=5/5`. Edits are CPU-bound on one core; the edits improved against the recorded `efb0398` baseline while reads are unchanged within noise.

| scenario | baseline `efb0398` | final `5f65d78` | delta |
|---|---:|---:|---:|
| clean 30k edit | 201.9 ms | 175.2 ms | −13.2% |
| drift 30k edit | 356.5 ms | 278.3 ms | −21.9% |
| 3k edit | 32.8 ms | 30.2 ms | −7.8% |
| 100k edit | 734.6 ms | 598.1 ms | −18.6% |
| batch 30k (5 edits) | 336.5 ms | 305.8 ms | −9.1% |
| cold read 30k | 83.4 ms | 83.0 ms | −0.5% |
| warm read 30k | 31.5 ms | 32.5 ms | +3.3% |

The issue's original baseline on `efb0398` was clean 30k ~217–221 ms (range 204–242), drift ~371–415 ms (range 366–454), and 100k ~709–761 ms. The final medians are below both the issue's baseline and the locally recorded baseline snapshot.

## Environment and reproduction

- Host: darwin/arm64, 10 logical CPUs, Node v26.14.0, pnpm v12.
- Final run: loadavg start `2.79 5.19 6.13`, end `3.03 5.13 6.10` (shared host with other agent panes; per-ticket runs saw loadavg 9–16).
- Harness: [scripts/bench-large-edit.mjs](../../scripts/bench-large-edit.mjs) bundles [scripts/bench-large-edit.ts](../../scripts/bench-large-edit.ts) with esbuild into `.tmp/` and spawns one fresh sandboxed Node process per scenario. Both files use `sandboxEnv` from [scripts/lib/sandbox-env.mjs](../../scripts/lib/sandbox-env.mjs) and satisfy [test/arch/harness-state-isolation.test.ts](../../test/arch/harness-state-isolation.test.ts).
- Output: per-scenario median/min/max, all wall samples, CPU median/range, CPU/wall ratio, limiter note, per-scenario loadavg, error count, error messages, verified count, and per-run samples; JSON schema is `{ host, loadavg, isolation, totalErrors, scenarios }`.

Exact commands:

```bash
node scripts/bench-large-edit.mjs --json tmp/bench-410.json > tmp/bench-410.txt 2>&1
node scripts/bench-large-edit.mjs --only clean-30k
```

The `--only clean-30k` filter worked and timed only the clean 30k scenario. `tmp/` JSON/txt outputs from the baseline and per-ticket runs (#406–#410) are local evidence and are not committed.

## Scenario definitions and isolation contract

| slug | kind | lines | targets / window | runs |
|---|---|---:|---|---:|
| `clean-30k` | edit | 30,000 | target line 25,000; setup read window `{offset:25000, limit:1}` | 5 |
| `drift-30k` | drift | 30,000 | target 25,000; after setup read, 5 lines are inserted at the top before the edit | 5 |
| `edit-3k` | edit | 3,000 | target line 2,500 | 5 |
| `edit-100k` | edit | 100,000 | target line 99,500 | 5 |
| `batch-30k` | batch | 30,000 | five targets 3,000 / 9,000 / 15,000 / 21,000 / 27,000 in one edit call | 5 |
| `cold-read-30k` | cold read | 30,000 | first read in a fresh session, window `{offset:1, limit:2000}` | 5 |
| `warm-read-30k` | warm read | 30,000 | same window; untimed warmup read then timed read in the same session | 5 |

Isolation: one fresh process and one fresh sandbox store per scenario; each run gets a fresh fixture path and a fresh session key, so leases, served rows and snapshot lineage cannot leak across runs. Edit scenarios verify exact post-edit bytes on disk; read scenarios verify served rows and the target line (a plain read is byte-budgeted).

## Baseline vs final detail

Baseline = local recorded JSON on `efb0398` (loadavg start `5.58 6.37 5.41`, end `5.08 6.22 5.38`). Final = recorded JSON at `5f65d78` (loadavg start `2.79 5.19 6.13`, end `3.03 5.13 6.10`). Every row had `errors=0`, `verified=5/5`, and limiter `CPU-bound (process cpu ≈ wall; single-core limiter)`.

| scenario | baseline wall median (range) | final wall median (range) | baseline CPU | final CPU | final CPU/wall |
|---|---:|---:|---:|---:|---:|
| `clean-30k` | 201.9 (189.7–232.9) | 175.2 (163.5–202.3) | 200.2 | 173.3 | 1.03 |
| `drift-30k` | 356.5 (342.5–377.9) | 278.3 (275.8–307.1) | 403.8 | 335.4 | 1.21 |
| `edit-3k` | 32.8 (28.8–47.9) | 30.2 (27.8–42.4) | 45.0 | 40.2 | 1.21 |
| `edit-100k` | 734.6 (694.9–755.2) | 598.1 (577.2–610.6) | 825.0 | 676.0 | 1.13 |
| `batch-30k` | 336.5 (322.2–378.9) | 305.8 (292.1–344.3) | 371.2 | 315.8 | 1.02 |
| `cold-read-30k` | 83.4 (81.4–108.3) | 83.0 (82.3–108.7) | 95.2 | 96.7 | 1.16 |
| `warm-read-30k` | 31.5 (30.6–32.8) | 32.5 (31.4–33.7) | 35.0 | 35.6 | 1.09 |

An earlier run at loadavg ~7 gave clean 179.6, drift 288.3, 3k 31.0, 100k 595.2, batch 302.9, cold 86.3, warm 35.6; the lower-load run above is recorded as final.

## Per-ticket progression and attribution

Medians in ms; the final column is the recorded `5f65d78` rerun. All rows had zero errors and verified post-edit bytes/rows.

| scenario | baseline | #406 | #407 | #408 | #409 | final (#410 rerun) |
|---|---:|---:|---:|---:|---:|---:|
| `clean-30k` | 201.9 | 179.3 | 184.3 | 172.6 | 174.6 | 175.2 |
| `drift-30k` | 356.5 | 327.9 | 324.4 | 279.2 | 274.3 | 278.3 |
| `edit-3k` | 32.8 | 31.2 | 31.0 | 30.2 | 30.9 | 30.2 |
| `edit-100k` | 734.6 | 607.6 | 605.7 | 576.5 | 592.4 | 598.1 |
| `batch-30k` | 336.5 | 314.8 | 308.0 | 294.6 | 302.3 | 305.8 |
| `cold-read-30k` | 83.4 | 82.3 | 90.7 | 86.0 | 86.6 | 83.0 |
| `warm-read-30k` | 31.5 | 30.8 | 36.0 | 31.8 | 32.2 | 32.5 |
| loadavg (start) | 5.6 | 12.8 | 15.6 | 15.2 | 9.7 | 2.8 |

Attribution with noise caveats:

- **#406 (reuse working-buffer anchors in finalize):** clean −22.6 ms (−11.2%), drift −28.7 ms (−8.0%), 100k −127.0 ms (−17.3%), batch −21.6 ms (−6.4%); reads essentially flat. Removing one full-file stable-anchor pass scales with file size, which matches the largest gain landing on 100k.
- **#407 (compact lineage reads for working-buffer init):** clean +5.0 ms, drift −3.4 ms, 100k −1.9 ms, batch −6.8 ms, 3k −0.1 ms. Movement is small and within host noise; the slice removes intermediate row reads/maps, not a full-file pass, so no median win is claimed here.
- **#408 (carry aligned identities into snapshot materialization):** drift −45.2 ms (−13.9%), clean −11.7 ms, 100k −29.2 ms, batch −13.4 ms. Removing the second pairing pass lands most clearly on the drift path, where pairing is the extra cost.
- **#409 (reuse parsed served mirror within a turn):** clean +2.0 ms, drift −4.9 ms, 100k +15.9 ms, batch +7.6 ms, reads within noise. The parse cache is worth ~1–2 ms per edit at this mirror shape, below N=5 noise; its effect is measured separately below.
- **Final rerun vs #409:** clean +0.6 ms, drift +4.0 ms, 100k +5.7 ms, batch +3.6 ms, cold −3.7 ms, warm +0.3 ms — consistent with load variation; no regression signal.
- Host load differed across tickets (9–16 for #406–#409 vs 5.6 baseline and 2.8 final), so cross-ticket deltas are directional and magnitude-approximate, not controlled A/B comparisons.

## #409 dense-mirror parse measurement

The standard scenarios use windowed reads (`limit: 1` anchor windows for edits; `limit: 2000` for read scenarios), so the served mirror is a null-padded array up to the highest served position (25k–27k slots with a few hashes for edit setups, 2k slots for read scenarios). A fully populated 30k mirror is not exercised by the seven standard scenarios.

Ad hoc measurement at HEAD (Node v26.14.0, darwin/arm64, loadavg ~6–7; temporary script under `tmp/`, not committed):

- Dense 30k anchor mirror, `JSON.parse` + `HASH_RE` validation: median **2.44 ms/call** (min 2.16, 20 iterations). This is the same order as #409's recorded ~1.94 ms/call under different host load.
- Null-padded 25k mirror with one hash: median **0.38 ms/call** (min 0.36).
- Four consecutive unchanged `handle.load()` calls on one 30k mirror: 120,000 elements loaded in 3.63 ms total with exactly **1** `JSON.parse` of the hashes payload (wrapped `JSON.parse` counter), confirming the 4 parses → 1 parse reduction.

The fresh profile agrees that repeated parse is no longer the served-mirror cost in these scenarios: `recordServedMirrorInTransaction` is 33.5 ms inclusive across 5 clean edits (~6.7 ms/edit, including mirror copy, `patchServed`, JSON stringify and SQLite write), while `readServedMirror` including parse/validation is 2.5 ms across those 5 edits.

## Remaining bottleneck attribution at HEAD

Method: bundle `scripts/bench-large-edit.ts` with esbuild to `.tmp/bench-large-edit.prof.mjs`, run one worker per scenario under `node --cpu-prof --cpu-prof-dir tmp/prof --cpu-prof-name <slug>.cpuprofile ... --worker --only <slug> --store "$(mktemp -d)"`, and aggregate self/inclusive samples to bundle source modules. Profiles stay under `tmp/prof/` and are not committed. Each worker profile includes one-time process/module import (~430–457 ms), fixture setup, and five samples (each sample = setup read + timed edit for clean/drift, or one read for cold), so worker totals exceed the sum of timed tool calls and overlapping inclusive figures are not additive.

Clean-30k worker profile (total sampled 1,934.7 ms):

| bucket | evidence | reading |
|---|---|---|
| process/module startup | ~430 ms self, 22.2% | one-time per worker; outside timed tool call |
| SQLite guarded-statement calls | 411.3 ms self, 21.3%; 309.8 ms under `insertLineageBatch`, 46.2 ms `lineageLineIds`, 40.0 ms `lineageAnchors` | lineage persistence is the largest computed bucket |
| snapshot materialization | `materializeSnapshotInTxn` inclusive 466.3 ms (24.1%) across 10 materializations = 46.6 ms each; lineage insert ≈31 ms of that | clean edit commits one result materialization; setup read materializes its own snapshot |
| full-file hashing and anchor reuse | `hashesFor` inclusive 181.7 ms (9.4%); `reuseSurvivorHashes` 53.7 ms incl / 40.1 ms self; `buildNewByContent` 32.0 ms; `hashToIndex` 36.1 ms self; `canonDigest` 87.1 ms incl / 26.9 ms self; `splitLines` 49.5 ms self | JS-side full-file work; spans setup reads and edits |
| mutation and diff | `runMutateLoop` inclusive 155.0 ms (8.0%) | edit application and result preparation |
| served mirror | `recordServedMirrorInTransaction` 33.5 ms incl (1.7%; ~6.7 ms/edit); `patchServed` 22.3 ms; `readServedMirror` 2.5 ms | #409 leaves only copy/patch/serialize + write here |
| GC | 36.4 ms self (1.9%) | allocation pressure |

Drift-30k worker profile (total sampled 2,498.1 ms; +563.4 ms vs clean, matching the +108.7 ms/edit timed delta × 5):

| bucket | evidence | reading |
|---|---|---|
| process/module startup | ~457 ms self, 18.3% | one-time per worker |
| SQLite guarded-statement calls | 635.1 ms self, 25.4%; `insertLineageBatch` 469.2 ms, `lineageEntries` 95.2 ms, `lineageLineIds` 47.8 ms | drift performs 15 materializations across 5 samples vs 10 clean: setup read, edit-load drifted-content snapshot, committed result |
| latest-lineage read | `lineageEntries` 95.2 ms incl across 5 edit loads (~19 ms/edit) | reads the 30k lineage rows for alignment |
| drift alignment and pairing | `alignToLatestLineage` inclusive 257.2 ms (10.3%, ~51 ms/drifted edit load) / 98.1 ms self; `forcedBoundaryRun` self 66.8 ms; `pairSnapshots` inclusive 86.7 ms; `canonDigest` inclusive 120.3 ms | JS-side pairing and digest work unique to the drift path |
| snapshot materialization | `materializeSnapshotInTxn` inclusive 694.5 ms (27.8%) | extra intermediate materialization on edit load plus final result |
| GC | 80.1 ms self (3.2%) | larger intermediate maps/arrays in alignment |
| served mirror | ~6.5 ms/edit, unchanged | not a remaining drift bottleneck |

Read path (cold-read-30k worker total 1,306.9 ms): `materializeSnapshotInTxn` inclusive 283.6 ms across 5 cold reads (56.7 ms/read), of which `insertLineageBatch` is 149.6 ms (~30 ms/read); startup dominates most of the remainder. A cold read is dominated by first-snapshot materialization and lineage write, not by served-mirror parsing. Warm reads reuse the committed snapshot and cost ~32 ms.

## Caveats

- N=5 per scenario. Single outliers move ranges (for example a 108.7 ms cold read and a 42.4 ms 3k edit); medians are more stable than maxima.
- Host load varied materially (5.6 baseline, 9–16 during per-ticket runs, 2.8–5.2 final) because the host is shared by other agent panes. Treat sub-10% deltas and all cross-ticket magnitudes as noisy.
- CPU includes user + system time and can exceed wall when background or GC threads run; every scenario remains CPU-bound with CPU/wall ≥ 0.95.
- Worker profiles include ~430–457 ms of process startup and fixture work; percentages describe worker CPU, not the timed tool call. Per-materialization costs are derived by dividing by the observed materialization count (10 clean, 15 drift, 5 cold).
- No production code changed in #410; source behavior is `5f65d78` plus the harness commit.

## Next-decision framing

- The remaining cost is CPU-bound single-core work split across SQLite lineage persistence, full-file hashing/digesting/stable-anchor reuse, and drift alignment/pairing.
- `insertLineageBatch` is already native SQLite and costs ~31 ms per 30k materialization. A clean edit pays one result materialization; a drift edit pays two (edit-load drifted-content snapshot plus committed result) plus the latest-lineage read and pairing. A native JS rewrite would not remove that SQLite cost; reducing materializations or changing the lineage persistence shape would.
- A native/Rust/WASM rewrite of anchoring, hashing, canonical/raw digests, or patience alignment would target the JS-side buckets (hash/reuse, `canonDigest`, `alignToLatestLineage`/pairing). Before committing to that, the cheaper lever visible here is the drift path's extra materialization and latest-lineage transfer, plus the SQLite lineage insert cost itself; both are outside #405's no-schema/no-policy scope and should be decided as their own slice if pursued.
- Cold read cost is first-snapshot materialization/lineage write; warm read (~32 ms) is the floor for reads. Re-run the harness on a quiet host before using these numbers to lock any native-rewrite decision.



## Architecture optimization follow-up (#420–#424, 2026-12-18; final evidence 2026-12-18)

> **Historical wall-time record — superseded for gating (diagnostic history only):** the gate/waiver claims in this section are retired; active gating uses deterministic instruction/cycle ratios in the top section (#426/#428).

Scope: implement the ordered architecture slices from #419 and re-measure the committed large-file benchmark through the registered `read`/`edit` tools. The earlier sections above remain the historical #405/#410 baseline at `5f65d78`; this section supersedes it for current HEAD.

### Verdict

All seven required benchmark scenarios complete with `N=5`, `errors=0`, and `verified=5/5`. The edit gates are met: #421 clean-30k 86.3 ms (<90) and batch-30k 103.3 ms (<120); #423 clean-30k 56.5 ms (<65) and drift-30k 100.3 ms (<125); final #424 clean-30k 60.6 ms (<65) and drift-30k 105.4 ms (<125); remediation HEAD at loadavg 5.81 measured clean-30k 59.5 ms and drift-30k 99.7 ms (both edit gates still pass, zero errors, 5/5 verified). The **#420 cold-read gate (<55 ms) is marginal and not stable**: five quiet-host attempts at loadavg 3.56–4.15 produced cold-read medians 55.2, 58.9, 55.2, 54.9, and 52.7 ms; the gate was met in 2/5 attempts (54.9 ms attempt 4, 52.7 ms attempt 5; N=5, zero errors, 5/5 verified), missed in 3/5, and the attempt-median is 55.2 ms — **unstable**. A human waiver/follow-up decision is required (see Waiver and follow-up section). Warm-read remains a **genuine regression** versus the #419 baseline, confirmed by a same-harness/same-load A/B run and attributed to the stat-adoption transaction path. **Decision: stop this ticket sequence after #424; no WASM/native code is added in #419–#424.** The conditional single-commit drift trigger is not met; the batched-WASM conditional rule fires on quiet evidence and is recorded as a separate follow-up evaluation.

### Final #424 benchmark evidence (pre-remediation source)

Command:

```bash
node scripts/bench-large-edit.mjs --json tmp/bench-424.json > tmp/bench-424.txt 2>&1
```

Host: darwin/arm64, 10 logical CPUs, Node v26.14.0. Final run loadavg start `23.21 18.92 11.87`, end `21.92 18.72 11.84` (shared host with other agent panes). Every scenario reported limiter `CPU-bound (process cpu ≈ wall; single-core limiter)`, `errors=0`, `verified=5/5`.

| scenario | final wall median (range) | CPU median | CPU/wall | baseline recorded (#419) | delta vs recorded |
|---|---:|---:|---:|---:|---:|
| `clean-30k` | 60.6 ms (53.3–75.9) | 52.6 ms | 0.99 | 176.4 ms | −65.6% |
| `drift-30k` | 105.4 ms (98.4–128.3) | 114.4 ms | 1.08 | 275.3 ms | −61.7% |
| `edit-3k` | 20.4 ms (16.5–29.3) | 21.1 ms | 1.01 | 30.5 ms | −33.1% |
| `edit-100k` | 159.4 ms (153.1–206.4) | 163.9 ms | 1.00 | 605.0 ms | −73.7% |
| `batch-30k` | 79.5 ms (66.8–95.9) | 75.8 ms | 1.08 | 293.4 ms | −72.9% |
| `cold-read-30k` | 57.0 ms (41.3–66.5) | 69.0 ms | 1.35 | 81.0 ms | −29.6% (above 55 ms gate on this run) |
| `warm-read-30k` | 40.1 ms (35.9–43.0) | 46.1 ms | 1.13 | 31.6 ms | +26.9% (genuine regression) |

Local pre-change baseline measured at `adbf45c` (loadavg start `9.06 9.23 7.32`, end `9.56 9.35 7.39`): clean 187.1 (175.7–219.1), drift 297.8 (281.3–315.7), 3k 32.6 (27.2–44.7), 100k 671.5 (634.9–746.0), batch 310.9 (299.2–352.8), cold 87.8 (84.6–111.2), warm 33.1 (33.0–34.0) ms, all CPU-bound, 0 errors, 5/5 verified.

### Quiet-host retry evidence (all attempts recorded)

Command per attempt at HEAD `8b7119e` (source unchanged from `12c1267`):

```bash
node scripts/bench-large-edit.mjs --only cold-read-30k,warm-read-30k,drift-30k --json tmp/quiet-attempt-N.json
```

All attempts: N=5 per scenario, `errors=0`, `verified=5/5`, limiter reported `CPU-bound` (single-core); CPU medians are process CPU; range is min–max wall. No attempt was excluded or cherry-picked.

| attempt | loadavg start → end | drift wall median (range) / CPU / ratio | cold wall median (range) / CPU / ratio | warm wall median (range) / CPU / ratio |
|---:|---|---|---|---|
| 1 | `3.85 15.09 15.66` → `3.78 14.89 15.59` | 104.4 ms (89.5–131.8) / 113.2 / 1.09 | 55.2 ms (40.1–66.8) / 69.5 / 1.31 | 39.0 ms (35.9–44.5) / 43.4 / 1.08 |
| 2 | `3.78 14.89 15.59` → `3.78 14.89 15.59` | 97.8 ms (88.7–130.5) / 108.8 / 1.08 | 58.9 ms (40.4–66.3) / 74.6 / 1.32 | 39.5 ms (36.0–44.4) / 44.7 / 1.09 |
| 3 | `4.12 14.78 15.54` → `4.12 14.78 15.54` | 97.2 ms (86.8–125.7) / 106.9 / 1.13 | 55.2 ms (40.6–66.1) / 72.0 / 1.32 | 39.8 ms (38.0–44.2) / 48.6 / 1.20 |
| 4 | `3.56 14.31 15.37` → `4.08 14.23 15.33` | 127.7 ms (117.4–134.1) / 116.1 / 0.99 | 54.9 ms (39.7–67.9) / 67.1 / 1.37 | 38.4 ms (37.3–43.9) / 45.3 / 1.09 |
| 5 | `4.08 14.23 15.33` → `4.15 14.08 15.27` | 98.4 ms (97.2–144.6) / 110.3 / 1.09 | **52.7 ms** (38.1–64.3) / 71.4 / 1.44 | 40.4 ms (35.5–44.1) / 47.7 / 1.12 |

Quiet-host observations: cold-read was met in 2/5 attempts (54.9 ms attempt 4, 52.7 ms attempt 5), missed in 3/5 (55.2, 58.9, 55.2 ms), attempt-median 55.2 ms — unstable. Drift stayed >90 ms in every attempt (97.2–127.7 ms), satisfying WASM condition (a) on quiet evidence. Warm-read stayed 38.4–40.4 ms across all attempts, confirming the regression. A full seven-scenario run during a separate host contention spike (loadavg 24.6–33.5, mixed CPU/wall 0.58–0.83) measured clean 143.6/CPU85.1, drift 217.3/162.6, 3k 42.2/33.1, 100k 324.6/214.4, batch 149.8/109.1, cold 142.3/89.1, warm 104.9/61.2 ms; zero errors/5/5 verified; recorded as contention-affected, not quiet-host evidence.

### Warm-read regression — same-harness A/B profile (adbf45c vs 8b7119e)

Method: identical bundled worker + `node --cpu-prof` + sandbox env, run baseline (`adbf45c`) and HEAD (`8b7119e`) back-to-back at the same host loadavg (`8.98 14.09 15.22`); N=5 warm-read-30k samples each, zero errors, 5/5 verified, CPU-bound.

| metric | baseline `adbf45c` | HEAD `8b7119e` | delta |
|---|---:|---:|---:|
| warm wall median (range) | 34.5 ms (32.8–36.4) | 43.7 ms (41.0–52.1) | +9.2 ms (+26.7%) |
| warm CPU median | 46.7 ms | 53.8 ms | +7.1 ms |
| CPU/wall median | 1.35 | 1.19 | — |

Profile summary (whole warm worker, 5 samples, inclusive ms; same harness/method):

| function (inclusive) | baseline | HEAD | reading |
|---|---:|---:|---|
| `adoptStatSnapshotFor` | 96.6 | 149.9 | +53.3 ms / worker (~+10.7 ms per timed read), matching wall delta |
| `grantLeasesInTransaction` | 165.1 | 167.5 | +2.4 ms, unchanged |
| `leaseUpsertMany` | 143.8 | 144.5 | +0.7 ms, unchanged |
| SQLite `exec` wrapper inside adopt (`BEGIN/COMMIT` path) | 11.2 | 51.6 | +40.4 ms / worker; where the adopt delta lands |
| `materializeSnapshotInTxn` | 296.1 | 117.0 | −179.1 ms (packed-lineage materialization is faster) |
| `upsertSnapshots` / `upsertSnapshotsFor` | 378.2 | 132.5 | −245.7 ms (warmup materialization faster) |
| `lineageForLines` | 14.3 | 11.5 | −2.8 ms |
| `validateSnapshotLineageBlob` | 0 | 1.5 | remediation validation ~0.3 ms/read, not the cause |

A/B proves the warm-read regression is real and localized to the stat-adoption transaction path (`adoptStatSnapshotFor`), specifically its SQLite `exec` transaction step; lease upsert loops and remediation validation are not the cause. No clear in-scope code defect in #420–#423/remediation explains the SQLite `exec` delta, so the regression is recorded as genuine and the fix is listed as an explicit follow-up in the waiver section; #422's no-regression claim is scoped to its slice-local comparison (40.2 → 39.9 ms).

### Remediation-HEAD edit evidence and per-slice progression

Remediation re-evidence at HEAD `12c1267`/`8b7119e` loadavg 5.81/13.37/12.35: clean 59.5 ms (51.0–76.9, CPU 53.8, ratio 0.98), drift 99.7 ms (88.2–124.9, CPU 111.3, ratio 1.12), both CPU-bound, 0 errors, 5/5 verified. Both final edit gates pass.

| slice | head | loadavg (start) | clean-30k | drift-30k | batch-30k | cold-read | warm-read | gate result |
|---|---|---:|---:|---:|---:|---:|---:|---|
| baseline (#419) | `adbf45c` | 9.06 | 187.1 | 297.8 | 310.9 | 87.8 | 33.1 | reference |
| #420 columnar lineage | `f8f92a3` | 28.60 | 127.4 | 193.6 | — | 64.1 | — | clean <130 pass; drift <190 miss by 3.6 ms, cold <55 miss by 9.1 ms under loadavg 28–41 |
| #421 line table + turn state | `306bec1` | 24.58 | 86.3 | — | 103.3 | — | — | clean <90 pass; batch <120 pass; cold not measured |
| #422 lazy drift planner | `0e7b833` | 4.34 pre / 8.78 post | 84.1 → 73.7 | 135.5 → 126.9 | — | — | 40.2 → 39.9 | slice-local drift improvement (warm 40.2→39.9; already regressed vs #419); cold not measured |
| #423 fast canon/decode/dense-mirror/diff | `63c7450` | 4.67 | 56.5 | 100.3 | — | — | — | clean <65 pass; drift <125 pass; cold not measured |
| #424 final re-measure | `fa331c9` | 23.21 | 60.6 | 105.4 | 79.5 | 57.0 | 40.1 | content-verified/zero-error run; clean <65 pass, drift <125 pass, 100k 159.4 <250; cold 57.0 missed on this run; warm regression recorded |
| remediation + quiet retries | `8b7119e` | 3.56–4.15 | 59.5 (load5.81) | 97.2–127.7 quiet | — | 52.7–58.9 quiet | 38.4–40.4 quiet | both edit gates pass; cold met 2/5 (54.9, 52.7), missed 3/5, median 55.2 unstable; warm regression genuine |

Per-slice details:

- **#420 (packed columnar snapshot lineage, migration, 16 bytes/line vacuum pricing).** Gate run at loadavg start `28.60 41.55 30.75`: clean wall 127.4 ms (CPU 124.4, range 120.7–185.2), drift wall 193.6 ms (CPU 217.1, range 178.7–215.2), cold-read wall 64.1 ms (CPU 74.1, range 42.8–68.2). Clean gate passed; drift and cold gates missed under loadavg ~28–41. Drift was later brought under 125 ms by #422/#423; cold-read was later met in 2/5 quiet-host attempts (54.9, 52.7 ms), missed 3/5, attempt-median 55.2 ms — unstable.
- **#421 (shared LineTable, span-local anchor splicing, turn-scoped file state).** Gate run at loadavg start/end `24.58 21.60 19.81`: clean wall 86.3 ms (range 76.3–113.6, CPU 82.3), batch wall 103.3 ms (range 86.8–120.1, CPU 93.0); both gates passed. Untouched prefix/suffix anchors and line IDs are copied verbatim and only replacement lines allocate fresh anchors; committed-snapshot adoption still overrides provisional spliced identity; one `TurnFileState` owns served/canon/blocked/lease source per file for the turn.
- **#422 (lazy served-aware drift planner).** Pre-change HEAD `306bec1` at loadavg `4.34 11.90 16.25` versus post-change at loadavg `8.78 8.89 10.80`: clean 84.1 → 73.7 ms (CPU 78.9 → 74.1), drift 135.5 → 126.9 ms (CPU 153.4 → 144.3; range 119.6–155.5), warm-read 40.2 → 39.9 ms. An earlier post-change run at lower load (`4.32 5.79 10.94`) measured clean 75.5, drift 130.1, warm-read 39.2 ms. Drift improved slice-locally; warm-read's no-regression claim is scoped to this slice-local 40.2→39.9 comparison (already above #419 baseline; see A/B above).
- **#423 (canon fast path, single-pass decode, dense served-mirror writes, interval-bounded Myers (whole-content split retained)).** Gate run at loadavg start/end `4.67 5.75 6.07` / `4.85 5.77 6.07`: clean wall 56.5 ms (48.8–69.6, CPU 49.2), drift wall 100.3 ms (93.5–125.6, CPU 121.7); clean and drift gates passed. Cold-read was not measured in this slice. Bounded-diff work is interval-bounded Myers with whole-content line splitting retained (and duplicate-boundary identity fallback).
- **#424 final re-measure.** All seven scenarios completed with zero errors, verified content, N=5; clean/drift/100k edit gates met; cold-read 57.0 ms missed the 55 ms gate on that run; warm-read regression recorded.

### Remaining bottleneck attribution, profile tables and stop/go decision

CPU profiles use the bundled worker under `node --cpu-prof`, five samples per scenario; startup ~430–500 ms one-time per worker; temporary profiles under `tmp/prof/`, not committed.

**Drift-30k profile summary (remediation HEAD, worker total 1,305.7 ms, loadavg 8.03):**

| bucket / function | measured (ms) | per timed edit / reading |
|---|---:|---|
| `hashesFor` inclusive | 261.5 | timed portion after subtracting ~15.9 ms clean setup-read hashing analogue ≈245.6 ms across 5 samples |
| `alignToLatestLineage` (inside hashesFor) | 175.9 | pairing/digest core |
| `pairLineage` | 65.5 | 13.1 ms/edit; pure compute |
| `canonDigestU32` | 54.7 | 10.9 ms/edit; pure compute |
| `xxh32` | 17.3 | 3.5 ms/edit; pure compute |
| `canonHashes` + `rawHashes` | 15.0 + 10.1 | 3.0 + 2.0 ms/edit; pure compute |
| **pure compute per timed drift edit** | **≈54.1 ms/edit** | (261.5 − 15.9 + 15.0 + 10.1) / 5 |
| `materializeSnapshotInTxn` | 135.2 across 15 materializations | caller split: `upsertSnapshotFor` 51.4 (result commit, 10.3 ms/edit), `materializeBatch`/`upsertSnapshotsFor` 46.5 (setup read), `upsert`<-`hashesFor` 37.3 (setup read + intermediate drift snapshot) |
| intermediate drift snapshot path | 37.3 total / 5 = 7.5 ms/run | subtract clean setup-read analogue 9.8/5 = 2.0 ms → **≈5.5 ms per intermediate write** (even full 7.5 <10 ms) |
| `recordServedMirrorInTransaction` | 16.7 | 3.3 ms/edit |
| `genDiff` / `applyEdit` | 20.1 / 12.3 | 4.0 / 2.5 ms/edit |
| `validateSnapshotLineageBlob` | 3.4 | 0.7 ms/edit |
| `computeDrift` / `scanDrift` (lazy planner) | 1.3 | negligible |

Timed drift-tool CPU median at this run was 116.2 ms/edit. Subtracting timed fs/SQLite work (result commit ~10.3 ms, intermediate write ~5.5 ms, mirror ~3.3 ms, read/write ~6–10 ms) leaves ≈87–91 ms/edit; pure compute ≈54.1 ms/edit is ≈59–62% of that denominator (≥50%). The derivation is reproducible from the committed table above (values in `tmp/prof/*.json`/`.cpuprofile` are local dev artifacts, not committed).

**Stop/go decisions per #419 rule:**

1. **Conditional single-commit drift: DO NOT pursue.** The trigger is the intermediate drift snapshot write **alone** exceeding 10 ms, not a pooled materialization average. Isolated intermediate path is ≈5.5 ms/edit (full `upsert`<-`hashesFor` 7.5 ms/run including setup read, still <10 ms). It would also require an undo/rejection ADR and TLA+ model change, out of scope.
2. **Batched WASM compute kernel: conditional rule fires on quiet evidence; do NOT implement in #419–#424; record separate follow-up evaluation.** Condition (a) is an OR and is **met** on quiet host: drift-30k stayed 97.2–127.7 ms across the five quiet attempts (all >90 ms; clean 56.5–60.6 ms, 100k 159.4 ms <250). Condition (b) is **met** on the spec denominator (timed tool-call CPU excluding startup/fs/SQLite): pure compute ≈54.1 ms/edit vs ≈87–91 ms denominator ≈59–62% (≥50%), reproducible from the profile table above. Both (a)+(b) hold → rule fires; the recorded next step is a separate batched-WASM compute-kernel evaluation (pairing/hashing/canon) if drift >90 ms remains a target. No WASM/native code is added here per #419 scope.
3. **Stop after #424.** Edit gates are met; cold is unstable and warm regressed (see waiver). Remaining CPU is spread across snapshot materialization, drift alignment/pairing, and startup/fixture I/O.

### Waiver and follow-up for the human gate

Status of acceptance criteria:
- **Met:** correctness/security remediation (BLOB validation, quarantine, numeric pairing, single encoder, bounded-diff tests, shared LeaseSpanSource, vacuum actual-byte pricing); `pnpm run verify` and `pnpm run tla:check`; #421 clean<90/batch<120; #423 clean<65/drift<125; remediation clean 59.5/drift 99.7; #424 benchmark scenarios N=5 with zero errors and 5/5 verified; quiet-host cold-read gate met 2/5 (54.9, 52.7 ms), missed 3/5, attempt-median 55.2 ms — unstable; single-commit drift trigger not met.
- **Waiver/follow-up needed (human gate decision):**
  1. **Cold-read #420 <55 ms stability.** Attempts 4 and 5 achieved 54.9 and 52.7 ms; attempts 1–3 measured 55.2, 58.9, 55.2 ms (2/5 pass, 3/5 miss, attempt-median 55.2 ms — unstable). Human decision: waive as marginal/noise, or commission a cold-read follow-up (first-snapshot materialization/lineage write/startup).
  2. **Warm-read regression (genuine).** Same-harness A/B at loadavg 8.98: 34.5 ms baseline → 43.7 ms HEAD (+9.2 ms wall/+7.1 ms CPU). Cause localized to `adoptStatSnapshotFor` transaction (`exec` BEGIN/COMMIT 11.2→51.6 ms/worker; lease-upsert loop unchanged); no clear in-scope code defect identified in #420–#423/remediation. Follow-up: fix stat-adoption transaction cost; #422 no-regression claim is scoped slice-locally to 40.2→39.9 ms.
  3. **Batched-WASM evaluation.** Rule fires on quiet evidence (a: drift >90 ms; b: pure compute ~59–62% ≥50%); separate follow-up ticket to evaluate one batched WASM compute kernel; nothing implemented on this branch.
  4. **#420 drift gate initial miss (193.6 ms at loadavg 28–41)** was cured by #422/#423 (quiet drift 97.2–127.7 ms; remediation 99.7 ms).
  - **Deferred INFO follow-ups (non-blocking, historical at #424):** (1) vacuum cross-check `length(lineage)` against `line_count*16` and deduplicate the record-size constant (`src/snapshot-store/vacuum.ts:23` vs `src/snapshot-lineage.ts:13`); (2) remove dead `loadAnchorHomes` export and dead `1 AS is_null` column (`src/served-session/session.ts:1496`, `src/snapshot-lineage.ts:321`); (3) document the `withIdentity` usedBits-drop constraint (`src/hashline/line-table.ts:183-193`). (The former adoptStatSnapshotFor invalid-blob follow-up is fixed in this remediation: invalid/missing lineage returns false/rolls back; the record-size constant, dead helper/column and constraint doc were removed/documented in the post-#428 cleanup.)
- **Overall stop/go:** stop this branch after #424; no further code slices in this tranche. Human gate must explicitly waive or schedule follow-ups for cold-read stability (2/5 pass, median 55.2 ms — unstable), warm-read regression (+26.7% A/B), conditional WASM evaluation, and the three deferred INFO follow-ups listed above (record-size dedup and helper/column cleanup now addressed; see the deterministic section).


---

## #396 vacuum fast-path measurement and decision (2026-12-19)

### Method and decision rule

Issue #396 required a deterministic two-state measurement before choosing Option A (SQLite trigger-maintained committed-byte counter plus an O(1) post-insert check) or Option B (zero schema changes, computing totals/per-path counts first and skipping `listPinned` under budget).

- **Counters:** `scripts/lib/process-counters.ts` (`darwin-proc_pid_rusage-v4-node-ffi`: retired instructions primary, hardware cycles secondary), 3 unrecorded warm-up samples and `N=5` timed samples per state, fresh store/fixture/session per sample, `errors=0`, `verified=5/5` in every state. Wall/CPU/loadavg are diagnostic only.
- **SQL counts:** a `StatementSync.prototype` tracer recorded executed `all`/`get`/`run` statements and returned/changed rows; `EXPLAIN QUERY PLAN` captured the scan shape.
- **Scratch harness:** a dev-only worker under the gitignored `tmp/` directory (not committed, per task instruction to keep scratch out of tracked files; the deterministic regression tests are tracked).

| State | Paths x snapshots | Lineage bytes / snapshot | Committed snapshots | Total committed bytes |
|---|---:|---:|---:|---:|
| (a) small | 2 x 2 | 3,200 (200 lines) | 4 | 12,800 (12.5 KiB) |
| (b1) near-budget large | 10 x 10 | 480,000 (30,000 lines) | 100 | 48,000,000 (45.78 MiB) |
| (b2) adversarial | 400 x 10 | 11,776 (736 lines) | 4,000 | 47,104,000 (44.92 MiB) |

All three states are under the 50 MiB global budget and at/below the per-path retention window; inserts are under budget and require no eviction.

### Baseline at `12f9989`

```bash
BENCH_MODE=vacuum BENCH_JSON=tmp/vacuum-mode-baseline.json node tmp/run-bench-vacuum.mjs
BENCH_MODE=edit BENCH_EDIT_LINES=3000 BENCH_TARGET=2500 BENCH_JSON=tmp/edit3k-baseline.json node tmp/run-bench-vacuum.mjs
```

`vacuumSnapshots(db)` alone (N=5, errors=0, verified=5/5):

| State | Instructions median (min-max) | Cycles median | Executed SQL (rows) |
|---|---:|---:|---|
| (a) small | 551,989 (549,973-1,178,957) | 278,024 | `listSnapshots.all` rows=4; `listPinned.all` rows=0 |
| (b1) near-budget | 2,431,108 (2,411,232-2,641,934) | 1,132,699 | `listSnapshots.all` rows=100; `listPinned.all` rows=0 |
| (b2) adversarial | 109,116,152 (108,666,680-109,946,857) | 40,838,404 | `listSnapshots.all` rows=4,000; `listPinned.all` rows=0 |

Query plans: `listSnapshots` is `SCAN file_snapshots USING INDEX idx_snapshots_created` (reads every committed row and `length(lineage)` over the 47.1 MB of blobs); `listPinned` is `SCAN fs` with two correlated scalar subqueries: `SEARCH served_leases USING COVERING INDEX idx_leases_file_snapshot (file_path=? AND served_snapshot_hash=?)` and `SEARCH fu USING INDEX idx_file_undo_path (path=?)`.

Registered-tool `edit-3k` call on a store seeded to each state (N=5, errors=0, verified=5/5):

| State | Edit instructions median | Edit cycles median | Vacuum share of edit (vacuum median / edit median) |
|---|---:|---:|---:|
| (a) small | 77,779,273 | 33,816,502 | 0.71% |
| (b1) near-budget | 117,730,364 | 46,307,392 | 2.07% |
| (b2) adversarial | 178,743,517 | 76,869,445 | **61.0%** |

Attributable overhead on (b2) is 109,116,152 / 178,743,517 = **61.0%** of the snapshot-insert edit, and the (b2) edit minus (a) edit is 100,964,244 instructions, matching the vacuum scan delta. That is well above the 5% decision threshold -> **Option A** was implemented.

### Option A implementation and post-change verification

`src/hash-store.ts` provisions `snapshot_committed_bytes` (`id=1`, `bytes`) with insert/delete/update triggers on `file_snapshots` pricing `COALESCE(length(lineage), 0)` for committed rows. Table, triggers and backfill from existing rows are created together in one transaction inside the open sweep transaction on a fresh/upgrading store (or its own transaction when the stamp already matches), so raw SQL from any connection keeps the total ACID; `HASH_STORE_VERSION` was bumped 15 -> 16. Each open validates that the counter row is a non-negative safe integer and that all three stored trigger definitions match, recreating triggers and recomputing bytes from `SUM(...)` in one provisioning transaction on any mismatch; a full sweep also reconciles the counter against its scanned total. `src/snapshot-store/vacuum.ts` takes the fast path only when `protectSnapshotIds` is non-empty: read the counter, return immediately if over the global budget, otherwise probe path count/newest lineage only for the protected ids' paths. Over-budget or over-retention falls through to the full sweep; the full sweep computes totals/path counts first and defers `listPinned` until eviction is possible. `onStoreOpen` still runs the full snapshot listing.

```bash
BENCH_MODE=vacuum BENCH_JSON=tmp/vacuum-mode-candidate.json node tmp/run-bench-vacuum.mjs
BENCH_MODE=vacuum BENCH_FAST=1 BENCH_JSON=tmp/vacuum-fast-candidate.json node tmp/run-bench-vacuum.mjs
BENCH_MODE=edit BENCH_EDIT_LINES=3000 BENCH_TARGET=2500 BENCH_JSON=tmp/edit3k-candidate-2.json node tmp/run-bench-vacuum.mjs
```

Post-change full sweep (`vacuumSnapshots(db)` without protected ids, the `onStoreOpen` shape; N=5, errors=0, verified=5/5):

| State | Instructions median | Cycles median | Executed SQL (rows) |
|---|---:|---:|---|
| (a) small | 835,118 | 391,910 | `listSnapshots.all` rows=4; counter `get` rows=1; no pin probe |
| (b1) near-budget | 2,226,136 | 1,203,004 | `listSnapshots.all` rows=100; counter `get` rows=1; no pin probe |
| (b2) adversarial | 71,843,883 | 23,903,260 | `listSnapshots.all` rows=4,000; counter `get` rows=1; no pin probe |

Post-change insert fast path (`vacuumSnapshots(db, { protectSnapshotIds: [insertedId] })`; N=5, errors=0, verified=5/5):

| State | Instructions median | Cycles median | Executed SQL |
|---|---:|---:|---|
| (a) small | 766,297 | 336,774 | 3 `get` statements, rows=1 each: counter row, snapshot path, path count |
| (b1) near-budget | 821,890 | 603,507 | 4 `get` statements, rows=1 each: counter, snapshot path, path count, newest path lineage bytes |
| (b2) adversarial | 827,123 | 584,022 | 4 `get` statements, rows=1 each (same 4) |

The fast path executes no `listSnapshots` and no `listPinned` query. On (b2) it cuts the vacuum decision from 109,116,152 to 827,123 instructions (-99.2%, ~132x fewer), and the registered-tool `edit-3k` median drops from 178,743,517 to 68,544,159 instructions (ratio 0.383; cycles 24,361,288; one 336M GC outlier sample in the raw N=5 array, median reported). Small (a) and near-budget (b1) sweep results are the first two rows of each table above.

Structural regression tests in `test/core/snapshot-vacuum-fast-path.test.ts` pin: no full listing / no pin probe on an under-budget inserted snapshot (executed-SQL tracer), per-path retention for both the 10-snapshot cap and the tighter newest-lineage window plus protected-id behavior under an under-budget store, counter ACID across a second raw-SQL connection including combined committed+lineage updates and rollback, atomic backfill/trigger provisioning and healing of missing/stale-body triggers and stale-low bytes on reopen, full-sweep counter reconciliation, and the deferred pin probe in an under-budget full sweep. Existing vacuum, soft-overflow, lease-expiry, claim-pin and open-stamp tests remain green.

### Standard seven-scenario counter comparison vs `12f9989`

```bash
node scripts/bench-large-edit.mjs --json tmp/baseline-12f9989.json
node scripts/bench-large-edit.mjs --json tmp/candidate-12f9989-remediation4.json --baseline tmp/baseline-12f9989.json
```

Both runs: backend `darwin-proc_pid_rusage-v4-node-ffi`, N=5 per scenario, `errors=0`, `verified=5/5`; candidate comparison exit 0 with no unavailable or regression flag (loadavg diagnostic 3.49/7.83/8.95 to 3.95/7.78/8.92; wall/CPU/loadavg are not gates).

| Scenario | Baseline instructions | Candidate instructions | Instruction ratio | Baseline cycles | Candidate cycles | Cycle ratio |
|---|---:|---:|---:|---:|---:|---:|
| `clean-30k` | 559,618,889 | 522,539,312 | 0.9337 (improvement) | 143,877,975 | 127,399,600 | 0.8855 (improvement) |
| `drift-30k` | 1,087,282,673 | 1,068,047,343 | 0.9823 (neutral) | 290,630,587 | 280,170,341 | 0.9640 (neutral) |
| `edit-3k` | 77,372,389 | 75,523,971 | 0.9761 (neutral) | 26,136,253 | 24,938,849 | 0.9542 (neutral) |
| `edit-100k` | 1,918,202,977 | 1,815,872,889 | 0.9467 (improvement) | 510,059,205 | 436,695,401 | 0.8562 (improvement) |
| `batch-30k` | 750,191,083 | 748,369,485 | 0.9976 (neutral) | 175,950,530 | 174,704,268 | 0.9929 (neutral) |
| `cold-read-30k` | 656,370,071 | 581,042,837 | 0.8852 (improvement) | 173,527,038 | 142,029,276 | 0.8185 (improvement) |
| `warm-read-30k` | 323,562,039 | 238,563,099 | 0.7373 (improvement) | 97,489,216 | 62,839,734 | 0.6446 (improvement) |

Every scenario's instruction ratio (0.7373-0.9976) and cycle ratio (0.6446-0.9929) is <= 1.05. The trigger counter + fast path adds no measurable regression to the standard edit/read scenarios while removing the O(committed snapshots) scan from the common inserted-snapshot path.
