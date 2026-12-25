# Parser bugfix ablation

Parser bugfix ablation (`task2`) drives `pi` on a 2-file INI/config parser fixture (`src/parser.mjs`, `test/parser.test.mjs`) with 3 separated bugs, a 3-line comment block to remove, and a request to add tests, measuring in-place/delete/insert edit behavior, post-edit reread discipline, `#182` duplicate-line diagnostic, and correctness via hidden probes + worker tests.

## Sub-features

- `task2-multi-op` covers the prompt's combination of bug fixes, comment-block deletion, and test rewrites. The harness counts edit calls and validates results via worker tests + hidden probes; it does not assert a literal `text: ""` payload or exact insertion count.
- `task2-diff-chaining` is measured by `unnecessaryPostEditRereads` (successful reads after an edit whose returned anchors are all already served, zero new anchors), split full vs windowed; `justifiedPostEditRereads` tracks reads returning new anchors.
- `task2-no-dup182` records the `dup182` diagnostic: consecutive equal newly-added lines (trimmed, length > 8) in the final `git diff`. It is a heuristic diagnostic, not a primary gate or paired metric.
- `task2-probes` runs 3 hidden parser probes plus the worker's own `node --test` suite; the legacy-comment probe asserts `TODO: legacy header` is gone (not all 3 comment lines individually), and sorted keys, quoted `#`, and trimmed case-insensitive booleans/numbers are probed.

## How to get to it (user POV)

- Load `pi-better-edit` in `pi` and ask the agent to fix multiple parser bugs and add tests across two files.
- Drive via `ablate.mjs launch --task task2`.

## Driving it with ablate.mjs

Preconditions:

- `ablate.mjs doctor --model opencode-go/deepseek-v4.1-flash` prints `PASS` on all checks.
- `ablate.mjs prepare --run-id "$RUN_ID"` succeeded.

- **Launch workers.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs launch --run-id "$RUN_ID" --task task2 --model opencode-go/deepseek-v4.1-flash --thinking low --reps 3` (requires model/thinking; arms alternate by rep).
- **Wait for completion.** End your turn and wait for `rex-coordinator` doorbells until every worker in `pbe-verify-$RUN_ID` reaches `root_state=done`.
- **Score and capture proof.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs score --run-id "$RUN_ID"`. Inspect valid-run counts, probes + worker tests, paired deltas/CIs for `unnecessaryPostEditRereads`, `anchorErrors` by code (malformed/unknown/foreign/stale), `badPayload`, `batchAbort`, and edit rejections/rate.
- **Clean up.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs cleanup --run-id "$RUN_ID"` and verify evidence persists.

## Gotchas

- `task2` surfaces post-edit reread and malformed-payload behavior through scorecard metrics, not probe failures.
- Both `task1` and `task2` (and `task3`) can share one `--run-id` with sequential `launch` calls and one final `score`; do not run `cleanup` between waves because it deletes the scratch manifest/fixtures, and avoid re-launching the same task/model/rep (it overwrites that run dir).
- `editRejectionRate` is only an arm aggregate; paired metrics include `editRejections` counts, not the rate.
- `reps 3` is an iteration sample; use adequate matched pairs before keep/prune decisions. The retired blended score and legacy `RedReads`/`#182 Dups` columns no longer exist in the scorecard.
