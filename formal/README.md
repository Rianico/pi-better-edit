# `formal/` — line-identity kernel, model-checked

`LineIdentityMVCC.tla` models the part of the tool that decides **which line an anchor names, which line an edit mutates, which snapshots may be evicted, and what undo restores**. It exists to check two things:

1. the safety invariants of `docs/spec/content-addressed-line-identity-mvcc.md` hold under every interleaving the model allows, and each invariant is non-vacuous (a flipped defect breaks it);
2. whether a proposed simplification — granting leases for only the changed line instead of the whole file (#395) — preserves them.

## Run

```sh
pnpm run tla:check
```

Needs a JVM and `tla2tools.jar` (`TLA2TOOLS_JAR`, else `~/.cache/tla2tools/tla2tools.jar`). Without either the script skips with a note; it is a modelling gate, not a build dependency. Each `LineIdentityMVCC.<name>.cfg` carries its expected verdict in `scripts/check-tla.mjs`; a `bug-` config must fail the named invariant.

## What the model contains

| variable | meaning |
| --- | --- |
| `disk` | file bytes on disk, as a sequence of line contents |
| `snaps` | content-addressed snapshots; each live lineage is a sequence of `[id, c]` |
| `latest` | the snapshot mirrored for `disk` (`0` when desynced) |
| `leases` | per session, `anchor -> [lineId, snap, retired]` |
| `undo` | per session, the snapshot to restore and the post-edit content it is versioned against |
| `nextLineId` | the monotonic identity counter |
| `violations` | ghost tags recorded when a buggy path commits an unsafe write |

Actions: `Read` (full or one-line window, upsert contract), `Materialize` (drift sync: adopt by content or create by pairing), `ExtChange` / `ExtInsert` / `ExtDelete` (external writes), `Commit` (substitution with identity survivors, retirement, grant per `GrantScope`), `Edit` (lease `lineId` → position), `EditBuggy` (counterfactual ADR-0008 fallback), `Undo`, `Vacuum`.

Anchors are `<content, occurrence ordinal>`, injective within a snapshot — the duplicate-twin collision surface, abstracted from the 4-character spelling.

Invariants checked: `TypeInvariant`, `LeasesRetainSnapshot`, `SyncedLeasesNameLiveLines`, `UndoTargetRetained`, `LineIdsMonotonic`, `NoViolations`.

## Abstractions and bounds

- `Contents = {"a","b"}`, `MaxLines = 2`: enough for duplicate twins and swaps.
- Commits are substitutions whose identities survive through the working buffer (`descriptor.lineIds`).
- **Pairing is a relation, not a heuristic.** With `PairingMode = "any"` drift materialization explores every monotone content-matching pairing, so a passing config does not depend on the shipped engine's tiebreak — Patience + LIS picks one matching from that relation. `PairingMode = "greedy"` fixes one greedy matching to keep the largest eviction sweep tractable.
- **Not modelled** — these are claimed only as arguments, not as checked facts: the TTL / epoch / 1-hour-grace arithmetic in the vacuum pin query (`RESOLVABLE_LEASE_SQL`); the served mirror (`served_session_meta.hashes`) and `verifyRebasedSpan`'s interior-anchor check; the rendered diff and boundary-rule payload text; `isUniformLeaseFastPath`'s coordinate-space choice; multi-line spans; liveness.
- Undo is modelled per session, matching the store's composite `(session_id, path)` key; its `transaction_id` / `raw_pre` / `anchor_generation` intent columns are omitted.
- `MaxLineIds` bounds fresh identity allocation and `MaxSnaps` bounds live snapshots. Paths that would exceed a bound are truncated, so each config is a bounded sweep *up to* its bound (`-deadlock` stops TLC reporting the truncation as an error).

## Config matrix

`PairingMode` is `any` (every monotone matching) unless noted.

| config | behaviours | verdict | distinct states |
| --- | --- | --- | --- |
| `identity` | edits + drift + partial reads | PASS | 3,366 |
| `diff-grant` | `identity` with `GrantScope = "diff"` | **PASS** | 3,558 |
| `undo` | edits + undo | PASS | 3,582 |
| `full` | edits + drift + undo + eviction, 2 sessions | PASS | 55,914 |
| **`diff-grant-full`** | `full` with `GrantScope = "diff"` | **PASS** | 205,626 |
| `gc` | drift + eviction, no edits (`greedy`) | PASS | 2,962,884 |
| `bug-fallback` | ADR-0008 anchor-spelling fallback | FAIL `NoViolations` | — |
| `bug-retire` | materialization skips lease retirement | FAIL `SyncedLeasesNameLiveLines` | — |
| `bug-vacuum` | vacuum ignores pins (`greedy`) | FAIL `LeasesRetainSnapshot` | — |
| `bug-undo` | undo ignores the content version | FAIL `NoViolations` | — |

## Findings

1. **Sparse grant is safe in the model.** `diff-grant` and `diff-grant-full` (sparse grant with eviction, undo and two sessions enabled) satisfy every invariant the dense-grant configs satisfy, over every monotone drift pairing. The dense whole-file grant that costs 320–410 ms for a 30k-line edit is defensive, not load-bearing — while commits preserve identity and resolution goes through the lease's `lineId`, never the anchor spelling.
2. **`isUniformLeaseFastPath` is a coordinate-space selector, not a verification exemption.** `resolveLeasedEdit` runs `verifyRebasedSpan` on both paths (`src/hashline/resolve.ts`). Sparse grant leaves unchanged leases with the old `served_snapshot_hash`, so edits take the `line_lineage` remap instead of applying served coordinates directly; the model does not measure that difference, and it is not a correctness condition. Refreshing the column in one `UPDATE` measured 24–26 ms for 30k rows against 89–94 ms for the dense upsert path in an isolated `node:sqlite` bench of the same `served_leases` shape (30,000 rows, three runs each) — an in-edit gain, not a requirement.
3. **Retirement is what keeps live leases naming live lines**, not what makes a stale anchor fail closed: an unretired lease whose line vanished still cannot resolve, because `Edit` requires the `lineId` in the current lineage.
4. **Each defensive mechanism is separately necessary**: skipping retirement, ignoring pins, ignoring the undo version, or falling back to the anchor spelling each breaks an invariant.
