# Specification Index & Architectural Roadmap

This directory houses the formal engineering specifications for `pi-better-edit`.

---

## Authoritative Specification

> [!IMPORTANT] Precedence & Normative Authority
> Section §9 of [`content-addressed-line-identity-mvcc.md`](content-addressed-line-identity-mvcc.md) constitutes the sole normative text for Revision 25. The standalone documents `stale-identity-reject-and-serve.md` and `mvcc-session-failure-handoff.md` are retained as non-normative historical analysis and triage records.

- **[`content-addressed-line-identity-mvcc.md`](content-addressed-line-identity-mvcc.md)**
  **Status:** Authoritative (Revision 25)
  **Implementing ADRs:** [ADR-0016](../.archive_adrs/0016-content-addressed-line-identity-supersedes-healing.md), [ADR-0017](../.archive_adrs/0017-lru-vacuum-supersedes-epoch-concurrency.md), [ADR-0018](../.archive_adrs/0018-region-scoped-rejection-serves.md), [ADR-0020](../.archive_adrs/0020-unverified-range-replaces-unserved-range-boundary-rule-for-retired-identities.md), [ADR-0023](../.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md)
  **Scope:** The definitive specification for (File, Content)-Addressed Line-Identity MVCC, CAS snapshots, monotonic `line_id` allocation, $O(m \log m)$ Patience LIS pin backbones, and working buffer delta rebasing.

---

## Active Component Specifications

| Specification | Status | Scope & References |
| :--- | :--- | :--- |
| **[`search-and-read-evolution.md`](search-and-read-evolution.md)** | **ACTIVE** | Multi-window disjoint reads, window-level admission, and verbatim rendering modes. Cited by `src/file-content/detection.ts` and `src/edit-response.ts`. Implementing ADRs: [ADR-0033](../.archive_adrs/0033-bash-view-interception.md), [ADR-0040](../.archive_adrs/0040-read-payload-single-shape.md), [ADR-0041](../.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md). |
| **[`boundary-duplication-removal.md`](boundary-duplication-removal.md)** | **ACTIVE** | Sole rationale and invariants for skipping boundary line pairing and retiring boundary duplication heuristics (no separate ADR). |
| **[`stale-identity-reject-and-serve.md`](stale-identity-reject-and-serve.md)** | **ANALYSIS RECORD** | Detailed analysis and rationale for the Revision 25 stale identity rejection and recovery payload (normative text lives in `content-addressed-line-identity-mvcc.md` §9). Linked by [ADR-0018](../.archive_adrs/0018-region-scoped-rejection-serves.md) and [ADR-0020](../.archive_adrs/0020-unverified-range-replaces-unserved-range-boundary-rule-for-retired-identities.md). |
| **[`mvcc-session-failure-handoff.md`](mvcc-session-failure-handoff.md)** | **TRIAGE RECORD** | Triage findings and failure handoff analysis for the Revision 25 patch (non-normative). Linked by [ADR-0018](../.archive_adrs/0018-region-scoped-rejection-serves.md) and [ADR-0020](../.archive_adrs/0020-unverified-range-replaces-unserved-range-boundary-rule-for-retired-identities.md). |
| **[`invisible-codepoint-disclosure.md`](invisible-codepoint-disclosure.md)** | **ACTIVE** | Retirement record for the served-rows notice: the classifier layer stays as the edit-path disclosure foundation. Cited by `src/file-content/invisible.ts`.
| **[`latency-architecture-review.md`](latency-architecture-review.md)** | **ANALYSIS RECORD** | Measured latency attribution of the large-file edit path and the model-checked simplification candidates. Backed by `formal/LineIdentityMVCC.tla`. Issues #392, #395, #396. |
| **[ADR-0022. Fail-Closed Rests on Lineage Membership, Not the Retirement Sweep](../adr/0022-fail-closed-rests-on-lineage-membership.md)** | **ACCEPTED ADR** | Non-normative companion to the authoritative MVCC spec: the no-miswrite guarantee is owned by lineage membership at resolve time; `retireAbsentLeases` is bookkeeping for `SyncedLeasesNameLiveLines` and the boundary rule's UX, not safety. Evidence: `formal/LineIdentityMVCC.tla` (`BugRetireOff = TRUE` violates `SyncedLeasesNameLiveLines`, never commits a miswrite), `pnpm run tla:check`. Issue #399. |

---

## Historical & Milestone Specifications

These documents record early engineering iterations. Their decisions have been incorporated into accepted ADRs and the authoritative MVCC spec:

| Specification | Historical Status | Successor ADRs / Specifications |
| :--- | :--- | :--- |
| **[`served-state-range-verification.md`](served-state-range-verification.md)** | Milestone | Accepted in [ADR-0001](../.archive_adrs/0001-served-state-range-verification.md); deepened in [ADR-0023](../.archive_adrs/0023-lease-lineage-is-the-span-verification-authority-served-canons-retire.md). |
| **[`session-keyed-served-state.md`](session-keyed-served-state.md)** | Milestone | Accepted in [ADR-0002](../.archive_adrs/0002-session-keyed-served-state.md). |
| **[`unified-error-and-warning-contract.md`](unified-error-and-warning-contract.md)** | Milestone | Accepted in [ADR-0021](../.archive_adrs/0021-unified-error-and-warning-contract.md); amended in [ADR-0022](../.archive_adrs/0022-file-scoped-canons-and-fresh-read-stale-range.md), [ADR-0034](../.archive_adrs/0034-message-convergence-supersedes-adr-0021-decisions-3-and-4.md), [ADR-0035](../.archive_adrs/0035-estaleanchor-remedy-status-supersedes-adr-0022-remedy.md), and [ADR-0047](../.archive_adrs/0047-remediation-options-are-refusal-scoped-and-neutral.md). |
| **[`binary-selection-remediation.md`](binary-selection-remediation.md)** | Milestone | Adopted in [ADR-0036](../.archive_adrs/0036-optional-wire-fields-declared-nullable.md). |
| **[`merged-edit-payload.md`](merged-edit-payload.md)** | Milestone | Predecessor merged payload format; superseded by [ADR-0007](../.archive_adrs/0007-merged-edit-payload-hoisted-path.md) and [ADR-0015](../.archive_adrs/0015-named-object-edit-payload.md). |
| **[`compact-json-edit-payload.md`](compact-json-edit-payload.md)** | Milestone | Predecessor compact tuple payload; superseded by [ADR-0006](../.archive_adrs/0006-compact-json-edit-payload.md), [ADR-0015](../.archive_adrs/0015-named-object-edit-payload.md), and [ADR-0032](../.archive_adrs/0032-flat-wire-item-contract.md). |
| **[`error-code-consistency-audit.md`](error-code-consistency-audit.md)** | Milestone | Historical consistency audit of commit `7990a91`. Decisions incorporated into ADR-0020 and ADR-0021. |
