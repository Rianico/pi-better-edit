# Tool-prompt verification map

This directory is the maintained source for verifying the model-facing tool prompts of `pi-better-edit` (`read`, `edit`, `undo_last_edit`). Read this index before driving `pi`, then follow the matching feature file.

## Baseline preconditions

- Run inside an active Rex terminal block (`rex whoami` reports both `session:` and `block:`).
- `pnpm install` and `pnpm run build` have succeeded in the repository root.
- Run `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs doctor --model <model>` and require `PASS` on every check.
- Use a unique `RUN_ID` per run so `/tmp/pbe-prompt-verify-$RUN_ID` and `tmp/prompt-verify-evidence/$RUN_ID` never collide.
- Never drive a `pi` pane or Rex block that was not spawned by this run's `ablate.mjs launch`.

## Driving conventions

- Confirm the `pi` model and thinking level with the user before firing `ablate.mjs launch` (unless the user already specified them in the current request).
- Prepare isolated `baseline` and `candidate` bundles with `ablate.mjs prepare` before launching workers.
- Launch workers only through `ablate.mjs launch` (which uses `rex-coordinator` and pins `--no-extensions -e <bundle>/dist/index.js --no-skills --no-context-files --no-mcp --no-prompt-templates`).
- Wait for `rex-coordinator` doorbells rather than polling or sleeping.
- Score with `ablate.mjs score` before running `ablate.mjs cleanup`.
- Never delete `tmp/prompt-verify-evidence/$RUN_ID` during cleanup.

## Proof and skip reporting

- Static parity proof includes `pnpm run prompts:show` output and exact byte counts in `prompts-snapshot.txt`.
- Behavioral ablation proof includes `scorecard.md`, `scorecard.json`, raw JSONL transcripts in `transcripts/`, and blinded git diffs in `diffs/`.
- Record the model, thinking level, baseline git ref, and feature ID in the final verification report.
- Report any provider quota/auth error (`429`, `401`) or skipped model/task explicitly; never mark a skipped feature as verified through another feature.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the model-facing behavior under test, followed by exactly four H2 sections in order:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with ablate.mjs`
4. `Gotchas`

## Features

- [Prompt surface parity](./prompt-surface-parity.md) covers edit-mirror parity, ADR-0021 literal ban, byte budgets, and bundle freshness.
- [Multi-file refactor ablation](./multi-file-refactor-ablation.md) covers `task1` (multi-file refactor, validation/tests, post-edit reread metric, parallel-violation diagnostics).
- [Parser bugfix ablation](./parser-bugfix-ablation.md) covers `task2` (parser bug fixes, diff-anchor chaining, `#182` duplicate-line diagnostic).
- [Ledger failed-test ablation](./ledger-failed-test-ablation.md) covers `task3` (large ledger fixture with failing baseline tests, failed-test recovery, parse/summary/format probes).
- [Weak-model contract recovery](./weak-model-contract-recovery.md) covers weaker models (`opencode-go/muse-ember-1.1 --thinking low`) for contract compliance, error recovery, and post-edit reread discipline.
