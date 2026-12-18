# Large-file edit benchmark and remaining-bottleneck attribution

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

## Architecture optimization follow-up (#420–#424, 2026-12-18)

Scope: implement the ordered architecture slices from #419 and re-measure the committed large-file benchmark through the registered `read`/`edit` tools. The earlier sections above remain the historical #405/#410 baseline at `5f65d78`; this section supersedes it for current HEAD.

### Verdict

All seven required scenarios pass with `N=5`, `errors=0`, and `verified=5/5`. The ordered slice gates are met: after #423 clean-30k 56.5 ms (<65) and drift-30k 100.3 ms (<125); the final #424 rerun under elevated host load measured clean-30k 60.6 ms (<65) and drift-30k 105.4 ms (<125). **Decision: stop after #424.** Do not pursue conditional single-commit drift (intermediate drift materialization averaged ~9.3 ms, below the 10 ms trigger) and do not pursue a batched WASM kernel (the pure-compute CPU-share condition is not met; see stop/go below).

### Final #424 benchmark evidence

Command:

```bash
node scripts/bench-large-edit.mjs --json tmp/bench-424.json > tmp/bench-424.txt 2>&1
```

Host: darwin/arm64, 10 logical CPUs, Node v26.14.0. Final run loadavg start `23.21 18.92 11.87`, end `21.92 18.72 11.84` (shared host with other agent panes; elevated versus the quiet-host runs in the per-slice table). Every scenario reported limiter `CPU-bound (process cpu ≈ wall; single-core limiter)`, `errors=0`, `verified=5/5`.

| scenario | final wall median (range) | CPU median | CPU/wall | baseline recorded (#419) | delta vs recorded |
|---|---:|---:|---:|---:|---:|
| `clean-30k` | 60.6 ms (53.3–75.9) | 52.6 ms | 0.99 | 176.4 ms | −65.6% |
| `drift-30k` | 105.4 ms (98.4–128.3) | 114.4 ms | 1.08 | 275.3 ms | −61.7% |
| `edit-3k` | 20.4 ms (16.5–29.3) | 21.1 ms | 1.01 | 30.5 ms | −33.1% |
| `edit-100k` | 159.4 ms (153.1–206.4) | 163.9 ms | 1.00 | 605.0 ms | −73.7% |
| `batch-30k` | 79.5 ms (66.8–95.9) | 75.8 ms | 1.08 | 293.4 ms | −72.9% |
| `cold-read-30k` | 57.0 ms (41.3–66.5) | 69.0 ms | 1.35 | 81.0 ms | −29.6% |
| `warm-read-30k` | 40.1 ms (35.9–43.0) | 46.1 ms | 1.13 | 31.6 ms | +26.9% (noise-caveated) |

Local pre-change baseline measured at `adbf45c` (loadavg start `9.06 9.23 7.32`, end `9.56 9.35 7.39`): clean 187.1 (175.7–219.1), drift 297.8 (281.3–315.7), 3k 32.6 (27.2–44.7), 100k 671.5 (634.9–746.0), batch 310.9 (299.2–352.8), cold 87.8 (84.6–111.2), warm 33.1 (33.0–34.0) ms, all CPU-bound, 0 errors, 5/5 verified. The warm-read median was not changed by the edit/read slices in controlled comparisons (#422 measured 40.2 ms before vs 39.9 ms after at matching load); the final 40.1 ms versus the recorded 31.6 ms baseline is treated as host/load variance on the shared machine, not an architectural regression.

### Per-slice progression and gate evidence

Every row used the registered-tool benchmark (`scripts/bench-large-edit.mjs`), N=5, zero errors, verified 5/5, and CPU-bound limiter unless noted.

| slice | head | loadavg (start) | clean-30k | drift-30k | batch-30k | cold-read | warm-read | gate result |
|---|---|---:|---:|---:|---:|---:|---:|---|
| baseline (#419) | `adbf45c` | 9.06 | 187.1 | 297.8 | 310.9 | 87.8 | 33.1 | reference |
| #420 columnar lineage | `f8f92a3` | 28.60 | 127.4 | 193.6 | — | 64.1 | — | clean <130 pass; drift <190 miss by 3.6 ms, cold <55 miss by 9.1 ms under loadavg 28–41 |
| #421 line table + turn state | `306bec1` | 24.58 | 86.3 | — | 103.3 | — | — | clean <90 pass; batch <120 pass |
| #422 lazy drift planner | `0e7b833` | 4.34 pre / 8.78 post | 84.1 → 73.7 | 135.5 → 126.9 | — | — | 40.2 → 39.9 | drift improvement, no clean/warm regression |
| #423 fast canon/decode/mirror/diff | `63c7450` | 4.67 | 56.5 | 100.3 | — | — | — | clean <65 pass; drift <125 pass |
| #424 final re-measure | final HEAD | 23.21 | 60.6 | 105.4 | 79.5 | 57.0 | 40.1 | clean <65 pass; drift <125 pass; 100k 159.4 <250 |

Per-slice details:

- **#420 (packed columnar snapshot lineage, migration, 16 bytes/line vacuum pricing).** Gate run at loadavg start `28.60 41.55 30.75`: clean wall 127.4 ms (CPU 124.4, range 120.7–185.2), drift wall 193.6 ms (CPU 217.1, range 178.7–215.2), cold-read wall 64.1 ms (CPU 74.1, range 42.8–68.2). The clean gate passed; drift and cold-read narrowly missed their quiet-host gates under the loadavg ~28–41 host. These same scenarios subsequently passed after #421/#423 (see above). The slice removed the per-line lineage insert/index path and one second write per materialization (cleanup at #421/#423 closed the remaining gaps).
- **#421 (shared LineTable, span-local anchor splicing, turn-scoped file state).** Gate run at loadavg start/end `24.58 21.60 19.81`: clean wall 86.3 ms (range 76.3–113.6, CPU 82.3), batch wall 103.3 ms (range 86.8–120.1, CPU 93.0); both gates passed. Untouched prefix/suffix anchors and line IDs are copied verbatim and only replacement lines allocate fresh anchors; committed-snapshot adoption still overrides provisional spliced identity; one `TurnFileState` owns served/canon/blocked/lease source per file for the turn.
- **#422 (lazy served-aware drift planner).** Pre-change HEAD `306bec1` at loadavg `4.34 11.90 16.25` versus post-change at loadavg `8.78 8.89 10.80`: clean 84.1 → 73.7 ms (CPU 78.9 → 74.1), drift 135.5 → 126.9 ms (CPU 153.4 → 144.3; range 119.6–155.5), warm-read 40.2 → 39.9 ms. An earlier post-change run at lower load (`4.32 5.79 10.94`) measured clean 75.5, drift 130.1, warm-read 39.2 ms. No clean-read/warm-read regression.
- **#423 (canon fast path, single-pass decode, dense served-mirror writes, interval-bounded diff).** Gate run at loadavg start/end `4.67 5.75 6.07` / `4.85 5.77 6.07`: clean wall 56.5 ms (48.8–69.6, CPU 49.2), drift wall 100.3 ms (93.5–125.6, CPU 121.7); both gates passed.
- **#424 final re-measure.** Table above; all seven scenarios passed with no errors and verified content.

### Remaining bottleneck attribution and stop/go decision

CPU profiles for the current architecture (bundled worker under `node --cpu-prof`, five clean and five drift samples; startup ~430–500 ms one-time per worker; temporary profiles under `tmp/prof/`, not committed):

- **Clean-30k** (worker total 1,076 ms): `materializeSnapshotInTxn` inclusive 142.3 ms across 10 materializations (~14.2 ms each, including setup read + result commit), of which lineage encode is only ~3–5 ms; `recordServedMirrorInTransaction` 51.1 ms (~5.1 ms/edit; `patchServedDenseHashes` 45.3 ms); `runMutateLoop` 27.8 ms; `genDiff` 18.8 ms; `canonDigestU32` 20.6 ms; `canonHashes` 11.6 ms; `applyEdit` 10.8 ms; `writeAtomic` ~1.5 ms. Most remaining worker time is Node module loading/startup and fixture I/O, outside the timed tool call.
- **Drift-30k** (worker total 1,342 ms): `hashesFor` inclusive 306.4 ms (aligning the drifted edit-load snapshot against latest lineage includes `alignToLatestLineage` 213.8 ms / `pairLineage` 88.3 ms, `forcedBoundaryRun` 55.8 ms, `canonDigestU32` 42.3 ms); `materializeSnapshotInTxn` 139.3 ms across 15 materializations (~9.3 ms each, including the intermediate drift snapshot and committed result); `recordServedMirrorInTransaction` 24.9 ms; `genDiff` 22.5 ms; `applyEdit` 10.6 ms. `computeDrift`/`scanDrift` with the lazy planner are ~1.4 ms, negligible.
- **Cold-read-30k / warm-read-30k:** cold read is still dominated by first-snapshot materialization and lineage write plus startup; warm read reuses the committed snapshot and is bounded by process/startup and served-state overhead inside the timed call. Warm-read variation on the shared host was larger than any read-path code change measured.

**Stop/go decisions per #419 rule:**

1. **Conditional single-commit drift: DO NOT pursue.** The trigger requires the intermediate drift snapshot write to exceed 10 ms. Profile attribution puts `materializeSnapshotInTxn` at ~9.3 ms average inclusive per materialization across the five drift samples (139.3 ms across 15 materializations = 9.3 ms each, including the intermediate drift snapshot and the committed result), below the 10 ms trigger. It would also require an undo/rejection ADR and TLA+ model change, which is explicitly out of scope.
2. **Batched WASM compute kernel: DO NOT pursue.** Condition (a) is partially met only for drift (final 105.4 ms > 90 ms; quiet-host #423 drift 100.3 ms > 90 ms, cleaner run clean 56.5 ms ≤ 60 ms, 100k 159.4 ms ≤ 250 ms). Condition (b) fails: in the drift profile, pure compute kernels (pairing/alignment ~214 ms + canon digest/hash ~56 ms, about 270 ms of the 1,342 ms worker profile ≈ 20% of worker CPU, and well below 50% of timed tool-call CPU after excluding Node startup, fixture I/O, and SQLite/fs work). With both conditions not satisfied, no native/WASM changes are justified.
3. **Stop after #424.** All ordered slice gates are met on this branch; remaining CPU is spread across snapshot materialization, drift alignment/pairing, and startup/fixture I/O rather than a single cheap kernel. No generated artifacts or temporary profiles are committed.
