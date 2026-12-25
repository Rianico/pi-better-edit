# Weak-model contract recovery

Weak-model contract recovery drives a smaller model (`opencode-go/muse-ember-1.1 --thinking low`) against `task1`, `task2`, or `task3` to check low malformed-payload/edit-rejection rates, successful recovery from `[E_*]` refusals, correctness, and post-edit reread discipline. Schema-prior deviation and repeated-payload behavior are inferred from bad-payload/rejection/error-code metrics and validity gates, not tracked as separate shape metrics.

## Sub-features

- `weak-schema-compliance` is assessed through `badPayload`, `editRejections`/`editRejectionRate`, and the validity gate (read+edit contract, no write/bash bypass) rather than a dedicated detector for `{ path, oldText, newText }` payload shapes.
- `weak-error-recovery` is assessed through edit rejection counts, error codes (`anchorErrors` four codes, `E_BAD_PAYLOAD`, `E_BATCH_ABORT`), recovery in subsequent edits, and all valid runs passing probes + worker tests. There is no dedicated repeated-payload metric.
- `weak-post-edit-chaining` primary metric is `unnecessaryPostEditRereads` — successful reads after edits returning only already-served anchors (split full/windowed).

## How to get to it (user POV)

- Load `pi-better-edit` in `pi` with `--model opencode-go/muse-ember-1.1 --thinking low` and run a multi-edit coding task.
- Drive via `ablate.mjs launch --run-id "$RUN_ID" --task task2 --model opencode-go/muse-ember-1.1 --thinking low --reps 3` (confirm model/thinking with the user first per SKILL unless already specified).

## Driving it with ablate.mjs

Preconditions:

- `ablate.mjs doctor --model opencode-go/muse-ember-1.1` prints `PASS` on all checks.
- `ablate.mjs prepare --run-id "$RUN_ID"` succeeded.

- **Launch workers.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs launch --run-id "$RUN_ID" --task task2 --model opencode-go/muse-ember-1.1 --thinking low --reps 3`. Stdout prints worker/block JSON.
- **Wait for completion.** Wait for `rex-coordinator` doorbells until all workers in `pbe-verify-$RUN_ID` are `root_state=done`.
- **Score and audit transcripts.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs score --run-id "$RUN_ID"`. Inspect `scorecard.md/json`: validity, probes + worker tests, all four anchor error codes, bad payloads, batch aborts, edit-rejection rate, and paired deltas/CIs.
- **Clean up.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs cleanup --run-id "$RUN_ID"` and verify evidence survives.

## Gotchas

- Weak models are sensitive to missing diff-chaining guidance and single-line target rules for `at: "before"/"after"`; `task2` surfaces post-edit reread and malformed-payload regressions through scorecard metrics (not probe failures).
- `anchorErrors` aggregates the four codes `E_MALFORMED_ANCHOR`, `E_UNKNOWN_ANCHOR`, `E_FOREIGN_ANCHOR`, `E_STALE_ANCHOR`; `src/domain-errors.ts` has additional range/OTHER codes that remain in `errorCounts` but not `anchorErrors`.
- Always compare candidate against baseline on the same model and thinking level; cross-model results are not paired. `task3` is the ledger failed-test fixture; all three tasks can share one run-id with sequential launches and one final score.
