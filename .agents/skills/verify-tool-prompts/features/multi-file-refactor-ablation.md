# Multi-file refactor ablation

Multi-file refactor ablation (`task1`) drives `pi` on a 4-file JavaScript fixture (`src/math.mjs`, `src/format.mjs`, 264-line `src/report.mjs`, `test/report.test.mjs`) to measure validity, hidden/worker tests, unnecessary post-edit rereads, error codes, parallel-violation diagnostics, turns/tokens, and paired deltas under the candidate prompts.

## Sub-features

- `task1-parallel-read` describes the fixture's independent files; the harness does **not** measure whether reads happen in parallel. Read failures surface as `readRejections` and `[E_*]` error counts, not a dedicated gate.
- `task1-batch-same-file` is a diagnostic: `parallelViolations` flags two or more `edit` tool calls on the same file in one assistant turn; it does not inspect the `edits` array or require a particular file to batch.
- `task1-no-speculative-edit` flags a same-turn `read` and `edit` on the same file via `parallelViolations`.
- `task1-probes` runs all 4 hidden `node --test` probes (moved `formatPercent`, `median`, fixed `clamp` preserving the existing `min > max` error, updated `summarizeSeries`/`renderMarkdownReport` with exact `Median: 25.00`) **and** the worker's own `node --test` suite.
- `task1-post-edit-rereads` is the primary metric: `unnecessaryPostEditRereads` counts successful reads after an edit to the same file whose returned anchors are all already served (zero new anchors), split full vs windowed; reads returning new anchors are `justifiedPostEditRereads`.

## How to get to it (user POV)

- Load `pi-better-edit` in `pi` (`pi --no-extensions -e ./dist/index.js`) and ask the coding agent to refactor a multi-file repository.
- Drive headlessly across baseline vs candidate arms via `ablate.mjs launch --task task1`.

## Driving it with ablate.mjs

Preconditions:

- `ablate.mjs doctor --model opencode-go/deepseek-v4.1-flash` prints `PASS` on all checks (includes `prompts:show` mirror/literal/budget and model availability).
- `ablate.mjs prepare --run-id "$RUN_ID"` succeeded and wrote `provenance.json`.

- **Launch workers.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs launch --run-id "$RUN_ID" --task task1 --model opencode-go/deepseek-v4.1-flash --thinking low --reps 3` requires `--model`/`--thinking`; arm order alternates across reps. Stdout prints spawned workers/blocks.
- **Wait for completion.** End your turn and wait for `rex-coordinator` doorbells; read with `coord.py read --receiver <orch> --ack` and check `status --group pbe-verify-$RUN_ID --json` until every worker is `root_state=done`.
- **Score and capture proof.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs score --run-id "$RUN_ID"` runs hidden probe + worker tests, logs to `probe-logs/`, writes `scorecard.md/json` with valid-only aggregates, paired deltas + deterministic bootstrap 95% CIs, and per-run rows.
- **Clean up.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs cleanup --run-id "$RUN_ID"` then confirm `tmp/prompt-verify-evidence/$RUN_ID/` still has `scorecard.md/json`, `provenance.json`, `probe-logs/`, `transcripts/`, `diffs/`.

## Gotchas

- If `opencode-go` returns `429 GoUsageLimitError`, run cleanup immediately so errored Rex panes do not linger.
- `reps 3` is an iteration sample; pre-register adequate matched pairs (SKILL recommends ~≥30/arm for ~1/run effects). The earlier identical-arm control showed high noise.
- Invalid-run gates: read+edit present, no `write` tool, no successful bash content reads (`cat/awk/grep/sed -n`, source `head/tail`) or bash mutation suspects, no untracked files, exactly one transcript, no missing/orphan tool results, matching launch/transcript model+thinking, non-empty diff. Invalid runs are listed with reasons and excluded.
- `task3` is a separate ledger failed-test fixture (see `ledger-failed-test-ablation.md`); footer/response experiments are not part of current product code.
