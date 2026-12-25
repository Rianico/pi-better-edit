# Ledger failed-test ablation

Ledger failed-test ablation (`task3`) drives `pi` on a large `src/ledger.mjs` fixture (~300 lines: 45 generated filler functions plus parse/summarize/format logic) and a `test/ledger.test.mjs` suite whose baseline tests fail on seeded bugs. It pressures failed-test recovery, targeted reading of a larger file, amount parsing/rounding, ledger summaries without mutation, and balance formatting.

## Sub-features

- `task3-baseline-failing-tests` seeds failing worker tests for signed/decorated amounts, rounded cents, unknown kinds, no input mutation, commas/sign/zero formatting; workers must repair source (and may extend tests).
- `task3-parse-amounts` hidden probe exercises `parseAmount` whitespace/commas/`-$` handling, half-up rounding (`1.005` -> `101`), and `RangeError` on empty/`$`/malformed input.
- `task3-ledger-summary` hidden probe verifies positive `incomeCents`/`expenseCents`, `balanceCents = income - expense`, `count`, unknown-kind `RangeError`, and input non-mutation.
- `task3-format-balance` hidden probe verifies leading `$`, thousands commas, two decimals, `-$` ordering for negatives, and `$0.00`.
- `task3-metrics` scores validity, hidden probe + worker `node --test`, `unnecessaryPostEditRereads`, anchor error codes, edit rejections, and efficiency like other tasks. No task3-specific probe or metric names are enforced in code beyond the task ID.

## How to get to it (user POV)

- Load `pi-better-edit` in `pi` and ask the agent to fix the ledger module and tests; baseline `node --test` fails.
- Drive via `ablate.mjs launch --task task3` under baseline vs candidate arms.

## Driving it with ablate.mjs

Preconditions:

- `ablate.mjs doctor --model opencode-go/deepseek-v4.1-flash` prints `PASS` on all checks.
- `ablate.mjs prepare --run-id "$RUN_ID"` succeeded (writes `task3` fixture + `probe-task3.mjs`).

- **Launch workers.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs launch --run-id "$RUN_ID" --task task3 --model opencode-go/deepseek-v4.1-flash --thinking low --reps 3` (requires model/thinking; reps default 3; arms alternate by rep).
- **Wait for completion.** End your turn; on each `rex-coordinator` doorbell read mail and check `status --group pbe-verify-$RUN_ID --json` until all wave workers are `root_state=done`.
- **Score and inspect.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs score --run-id "$RUN_ID"`. Confirm valid runs, probe + worker tests, paired `unnecessaryPostEditRereads` delta/CI, error code breakdown, and `probe-logs/`.
- **Clean up.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs cleanup --run-id "$RUN_ID"` and verify `tmp/prompt-verify-evidence/$RUN_ID/` persists.

## Gotchas

- Baseline worker tests intentionally fail before edits; a valid run must still install `read`/`edit` calls and produce a non-empty diff; worker-test failure lowers `workerTestsPass`/`testsPass` rather than validity.
- `task3` is large; workers may use targeted `read` windows, and justified reads returning new anchors do not count as `unnecessaryPostEditRereads`.
- Task3 is included in the `2 models × 3 tasks × reps` matched-pair design; when launched with `task1`/`task2` under one run-id, run waves sequentially (never cleanup between waves) and expect 3× the worker count.
- Earlier footer/response experiments were reverted; current product code has no extra edit-response footer.
