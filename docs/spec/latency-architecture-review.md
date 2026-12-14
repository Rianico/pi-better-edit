# Latency architecture review — large-file edit path (#392, #395, #396)

Status: analysis, not a commitment. Measurements on `main` @ `f90caba`, 10-core macOS
host, Node 26.14.0. Phase costs are `performance.now()` laps around real store calls
or before/after runs of the real `edit` tool; the model-checked claims come from
`formal/LineIdentityMVCC.tla` (`formal/README.md`).

## Where the time goes

Isolated runs of the registered `edit` tool on a generated file (idle host):

| lines | clean edit | drifted (+5 lines at top) |
| --- | --- | --- |
| 3,000 | 379–856 ms | — |
| 30,000 | 4,976–5,939 ms | 7,120–10,064 ms |

Phase attribution for one 30,000-line edit, warm store:

| phase | measured | share | note |
| --- | --- | --- | --- |
| read + hash + store load | 100–400 ms | ~20% | whole file re-read and re-hashed per edit |
| lease grant (`grantLeasesInTransaction`) | **320–410 ms** | **~45%** | 30,000 lease rows upserted per edit (#395) |
| `writeAtomic` | 120–280 ms | ~25% | whole file rewritten atomically |
| snapshot lineage write | 40–60 ms | ~7% | instrumented edit laps; micro-bench 63–91 ms → 37–42 ms after #394 |
| diff + render | 13–100 ms | ~5% | |
| `vacuumSnapshots` | 0 ms | — | 3.12 MB store; scans every snapshot, no fast path (#396) |

Two sizes put the scaling near linear (~10× cost for 10× lines); clean and drifted
runs land in the same band (n = 3 each), so pairing is not the dominant term. The
phase shares above come from laps on a single 30k-line file; treat them as
proportions, not absolute guarantees.

## What TLA+ settled

`formal/LineIdentityMVCC.tla` checks `LeasesRetainSnapshot`,
`SyncedLeasesNameLiveLines`, `UndoTargetRetained`, `LineIdsMonotonic` and
`NoViolations` over bounded sweeps (`MaxLineIds`, `MaxSnaps`; truncated paths end
at `-deadlock`) of 3.4k–3.0M distinct states:

| config | behaviours | verdict |
| --- | --- | --- |
| `identity` / `diff-grant` | edits + drift + partial reads, dense vs sparse grant | PASS / PASS |
| `undo` | edits + undo | PASS |
| `full` / `diff-grant-full` | edits + drift + undo + eviction, 2 sessions, dense vs sparse grant | PASS / PASS |
| `gc` | drift + eviction | PASS |
| `bug-*` (4) | retirement off, pins ignored, undo unversioned, anchor-spelling fallback | FAIL the named invariant |

- **Sparse lease grant preserves every invariant**, including with eviction, undo
  and two sessions enabled, and over *every* monotone content-matching drift
  pairing (not one heuristic tiebreak). The dense re-grant is defensive, not
  load-bearing: commits carry identities from the working buffer and resolution
  goes through the lease's `line_id`.
- **Each defensive mechanism is separately necessary**: flipping any one breaks a
  checked invariant.
- Not checked (arguments only): TTL / grace / epoch arithmetic in the pin query,
  the served mirror and `verifyRebasedSpan`'s interior-anchor check, the rendered
  diff, multi-line spans, liveness.

## Candidate refinements, ranked by measured payoff

1. **Sparse lease grant** (#395) — grant rows whose anchor→line_id binding changed
   instead of upserting all 30,000. Model-verified safe. Cost: the row-write part
   of the 320–410 ms lease grant. An isolated `node:sqlite` bench of the same
   table (30,000 rows, 3 runs) measured 89–94 ms for dense per-row upserts and
   24–26 ms for one `UPDATE` of `served_snapshot_hash` plus three changed upserts —
   the single-`UPDATE` variant is the conservative version of this change and
   still removes ~70% of the row writes.
2. **Fast-path coordinate remap (optional, not a correctness condition)** —
   `isUniformLeaseFastPath` selects served coordinates; verification runs on both
   paths (`src/hashline/resolve.ts`). Sparse grant leaves unchanged leases with
   the old `served_snapshot_hash`, sending edits through the `line_lineage`
   remap. The single `UPDATE` above keeps the fast path hitting; re-keying the
   predicate on line-id containment would avoid the update entirely. Measure the
   remap cost before choosing.
3. **Narrower lease rows** — `served_line_number` and `canon_hash` back the
   boundary-rule payload and canon evidence; dropping them means reading lineage
   on the boundary path. Only worth it alongside (1), and unmeasured.
4. **Vacuum cadence or an O(1) under-budget fast path** (#396) — 0 ms measured
   today; it lists every committed snapshot after every inserted snapshot, so it
   grows with the store. Cheap to bound, no measured payoff now.
5. **Snapshot lineage as a delta chain** — a 30k-line snapshot writes ~1.56 MB of
   lineage per edit and per-path retention is ~6 versions at the 10 MB budget.
   A positional delta is O(tail) on insert; doing it properly means order-keyed
   identities (fractional indexing). Big refactor for 40–60 ms — not recommended.
6. **`writeAtomic`** (120–280 ms) is the cost of atomic replacement; an in-place
   write would trade crash safety for latency. Not recommended.

## References

- `formal/README.md`, `formal/LineIdentityMVCC.tla`, `scripts/check-tla.mjs`
- #392 (attribution), #394 (lineage batching, landed), #395 (lease grant scope),
  #396 (vacuum sweep)
