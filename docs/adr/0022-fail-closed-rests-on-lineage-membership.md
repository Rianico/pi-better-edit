# ADR-0022. Fail-Closed Rests on Lineage Membership, Not the Retirement Sweep

Date: 2026-12-15

## Status

Accepted

Relates to [0001. Content-Addressed Line Identity (CAS/MVCC)](0001-content-addressed-line-identity-cas-mvcc.md), [0018. Mutation Pipeline Phase Ordering Is the Atomicity Contract](0018-mutation-pipeline-phase-ordering-is-the-atomicity-contract.md), and archived [0023. Lease Lineage Is the Span-Verification Authority; Served Canons Retire](../.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md). Evidence: `formal/LineIdentityMVCC.tla`, `formal/README.md`, `docs/spec/latency-architecture-review.md`. Issue: #399.

## Context

The authoritative spec [`content-addressed-line-identity-mvcc.md`](../spec/content-addressed-line-identity-mvcc.md) (§3.1.3, §7.1) presents the retirement sweep (`retireAbsentLeases`) beside the fail-closed intercepts as if the two carried the same safety weight. The model says otherwise: `Edit` requires the leased `line_id` to have a coordinate in the current lineage, so an unretired lease whose line vanished still cannot resolve. That distinction lived only in `formal/README.md` findings and a comment on #395 — the wrong home for a normative statement, because it decides what may be narrowed or deferred.

The evidence is plain. In `formal/LineIdentityMVCC.tla`, `Edit` is disabled unless the lease names a `line_id` with `LinePos(latest, lease.lineId) > 0`; resolution never consults the anchor spelling. With `BugRetireOff = TRUE` (the `bug-retire` config) TLC violates `SyncedLeasesNameLiveLines` — an active lease names a line absent from the mirrored lineage — and **never commits a miswrite**: `NoViolations` is not violated. `pnpm run tla:check` runs all ten configs (pass configs `identity`, `diff-grant`, `diff-grant-full`, `gc`, `undo`, `full`; counterfactual `bug-*` configs each fail their named invariant). In code, `resolveLineIdentity` (`src/hashline/lease-resolve.ts`) returns `stale` when a lease is retired or its `line_id` has no coordinate in `line_lineage(C)`; content is never consulted. `resolveLeasedEdit` runs the same whole-window `verifyRebasedSpan` gate on both the uniform fast path and the dynamic-rebase path: `isUniformLeaseFastPath` selects a coordinate space and exempts no span from verification.

## Decision

We will record that the no-miswrite guarantee is owned by **lineage membership at resolve time**, with retirement as bookkeeping and the boundary rule as UX.

1. **Resolution is the guarantee.** An edit resolves only through the lease's `line_id` in the current snapshot's lineage; `resolveLineIdentity` returns `stale` when that `line_id` has no coordinate in `line_lineage(C)`. The anchor spelling and the line content are never resolution inputs. This check rejects a vanished identity even when its lease was never retired, so fail-closed does not depend on the sweep having run.
2. **`retireAbsentLeases` is bookkeeping.** Setting `retired_at` after a commit keeps the invariant `SyncedLeasesNameLiveLines` (live leases name live lines), supplies the lease-derived served coordinate the boundary rule reports, and feeds snapshot pin bookkeeping. `BugRetireOff = TRUE` shows skipping it breaks that bookkeeping invariant while leaving `NoViolations` intact — retirement is not load-bearing for safety.
3. **The boundary rule is UX, not safety.** `[E_UNVERIFIED_RANGE]` (fresh-read window) and `[E_TARGET_LOST]` (rowless) shape the recovery the model sees for a stale identity. The write is already refused by lineage membership; the boundary rule never decides whether a stale identity may write.
4. **The consequence chain is decided, not proposed.**
   - **The lease grant may be sparse.** Only rows whose anchor→`line_id` binding changed need a lease; unchanged rows keep their earlier binding and resolution still goes through `line_id`. #395 landed this (`diffInfo.servedRows` plus a single hash refresh), and the model's `diff-grant` and `diff-grant-full` configs pass every invariant. The dense whole-file re-grant was defensive, not load-bearing.
   - **The retirement sweep may be deferred.** A stale lease that the sweep has not yet marked still cannot resolve through lineage membership. What a deferred sweep leaves stale is `SyncedLeasesNameLiveLines` bookkeeping and the boundary rule's served-coordinate/UX inputs, not the no-miswrite guarantee.
   - **The retired-lease grace pin is retention, not correctness.** Keeping a snapshot pinned for a retired lease inside the 1-hour grace (`VACUUM_RETIRED_PIN_MS`) is a retention cost, not a condition for refusing miswrites. This record makes no change to the grace window or its duration.
5. **This is a record, not a behaviour change.** No code, model, or normative spec text changes here. The authoritative spec remains Revision 25; a Revision 25→26 revision adopting this record is a maintainer-ratified change.

### Considered Options

- **Treat retirement as a co-owner of the fail-closed guarantee (the current spec framing).** Rejected: `bug-retire` violates only `SyncedLeasesNameLiveLines` and never `NoViolations`, so it overstates what the sweep carries and wrongly makes the grant, the sweep and the grace pin look like safety requirements.
- **Leave the distinction in `formal/README.md` findings and the #395 comment.** Rejected: design decisions about narrowing the grant or deferring the sweep need a normative, linkable record; a finding buried in a model README is not where a future editor will look.
- **Fall back to the anchor spelling when lineage lookup misses (ADR-0008 healing).** Rejected: the counterfactual `bug-fallback` config violates `NoViolations` by committing a miswrite — content placement is not identity, and the model exists to keep that prohibition explicit.
- **Make the new consequences (sparse grant, deferred sweep, grace pin) new work items in this record.** Rejected: they are consequences of the ownership decision already landed or already framed; this record states the decision, it does not open scope for behaviour changes, and it does not propose shortening the grace window.

## Consequences

Easier: future work may narrow the lease grant (#395) or defer the retirement sweep without weakening the no-miswrite guarantee; a reviewer can point to one normative owner for the guarantee; and the boundary rule's recovery shape stays separable from safety.

Harder: any change to resolution's `line_lineage` lookup or the lease's `line_id` identity reopens this record; `isUniformLeaseFastPath` must remain a coordinate-space selector only, never an exemption from `verifyRebasedSpan`; and `SyncedLeasesNameLiveLines` and the boundary rule's served coordinate still require retirement to run eventually, so removing the sweep outright is not licensed by this record.

Load-bearing assumptions: the formal model is bounded (`MaxLineIds`, `MaxSnaps`) and does not check TTL/grace/epoch arithmetic, the served mirror, multi-line spans, or liveness (listed in `formal/README.md`); the guarantee rests on the implementation continuing to reject through `line_lineage(C)` and never falling back to anchor spelling. Until a ratified specification revision adopts this record, §3.1.3/§7.1 still describe retirement beside the intercepts and should be read through this ADR.
