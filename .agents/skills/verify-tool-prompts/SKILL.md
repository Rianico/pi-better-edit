---
name: verify-tool-prompts
description: >-
  Verify pi-better-edit tool prompt changes (prompts/*.md, src/payload-contract.ts, readToolSchema)
  by driving real pi-coding-agent instances via rex-coordinator in isolated Rex panes against
  multi-file coding fixtures and scoring raw JSONL transcripts + worker/hidden tests. Use whenever
  editing tool descriptions, snippets, guidelines, or schema descriptions.
---

# Verify Tool Prompts (`pi-better-edit`)

Verify model-facing changes (`prompts/*.md`, `src/payload-contract.ts`, `readToolSchema`) by running blinded, order-balanced A/B ablations (`baseline` git ref vs `candidate` working tree) in real `pi` sessions spawned through `rex-coordinator`, auditing raw JSONL transcripts, and running both worker tests and hidden probes.

- **Surface:** `pi-coding-agent` extension registering `read`, `edit`, and `undo_last_edit` (`prompts/*.md`, `src/payload-contract.ts`, `src/read.ts`).
- **Isolation:** Each run uses a unique `--run-id`, builds isolated extension bundles in `/tmp/pbe-prompt-verify-<run-id>/`, clones disposable git fixtures per worker, and launches `pi` with `--no-extensions -e <bundle>/dist/index.js --no-skills --no-context-files --no-mcp --no-prompt-templates --session-dir <dir>`. Multiple runs can execute side by side without sharing state or touching the user's checkout.
- **Feature map:** Read [features/README.md](features/README.md) before driving any scenario.

## Doctor

Run this read-only preflight first whenever starting a verification pass or when anything looks off:

```bash
node .agents/skills/verify-tool-prompts/scripts/ablate.mjs doctor --model opencode-go/deepseek-v4.1-flash
```

Every line must print `PASS`: `pi`, `rex` (active session & block), `coord.py`, `esbuild`, `prompts:show` (`mirror=exact literal=none budget<=800`), and `model` availability.

## Launch

1. Build the local extension once (optional for `prepare`, which bundles candidate itself):
   ```bash
   pnpm run build
   ```
2. Prepare isolated `baseline` (default `HEAD`, or pass `--baseline <git-ref>`) and `candidate` (working tree) bundles plus clean git fixtures (`task1`, `task2`, `task3`) and hidden probes:
   ```bash
   RUN_ID="pv-$(date +%Y%m%d-%H%M%S)"
   node .agents/skills/verify-tool-prompts/scripts/ablate.mjs prepare --run-id "$RUN_ID" --baseline HEAD
   ```
   Ready when stdout prints JSON with `resolvedBaseline`, `baselineBytes`, `candidateBytes`, `candidateHash`, `scratch`, and `evidence`. `prepare` fails on prompt mirror drift, literal-mode leakage, or edit-description budget overflow and records git SHA/hashes/status in `provenance.json`.
3. **Confirm model before firing:** Before calling `ablate.mjs launch` (which spends API quota), ALWAYS confirm the target `pi` model(s) and thinking level with the user (for example via `ask_question` or a direct question, listing available options from `pi --list-models` such as `opencode-go/deepseek-v4.1-flash` and `opencode-go/muse-ember-1.1`), unless the user already named the exact model and thinking level in the current turn.
4. Spawn isolated `pi` workers via `rex-coordinator` for a mapped task (`task1` multi-file refactor, `task2` parser bugfix, `task3` failed-test ledger):
   ```bash
   node .agents/skills/verify-tool-prompts/scripts/ablate.mjs launch \
     --run-id "$RUN_ID" \
     --task task1 \
     --model <confirmed-provider/model> \
     --thinking <confirmed-level> \
     --reps 3
   ```
   Flags: `--arms baseline,candidate` (default; alternate arm order across reps), `--reps <positive integer>` (default 3), `--model <provider/id>` and `--thinking <off|minimal|low|medium|high>` are required, and `--orch <name>` defaults to `pbe-orch-$RUN_ID`.
5. End your turn and wait for `rex-coordinator` doorbells (never poll or sleep). On each doorbell, acknowledge mail and check group status:
   ```bash
   uv run --script "${REX_COORD_SCRIPT:-$HOME/.agents/skills/rex-coordinator/scripts/coord.py}" read --receiver "pbe-orch-$RUN_ID" --ack
   uv run --script "${REX_COORD_SCRIPT:-$HOME/.agents/skills/rex-coordinator/scripts/coord.py}" status --group "pbe-verify-$RUN_ID" --json
   ```
6. Once every worker in the group reports `root_state=done`, score the runs and capture proof artifacts:
   ```bash
   node .agents/skills/verify-tool-prompts/scripts/ablate.mjs score --run-id "$RUN_ID"
   ```

## Evidence and metrics

Proof artifacts are written to `tmp/prompt-verify-evidence/<run-id>/` (override with `--evidence-dir`) and **survive cleanup**:

- `provenance.json` — resolved baseline git SHA, candidate/baseline prompt-tree SHA-256, dirty status, node/pi versions, description budget.
- `prompts-snapshot.txt` — exact `pnpm run prompts:show` output and baseline vs candidate byte counts.
- `probe-logs/<run>-probe.log` and `<run>-worker.log` — hidden-probe and worker-suite test logs.
- `scorecard.md` & `scorecard.json` — per-arm aggregates, paired deltas with deterministic bootstrap 95% CIs, and per-run rows:
  - **Validity gate:** expected workers are reconciled against `manifest.launches[].spawned`; each run must have exactly one transcript, no missing/orphan tool results, matching launch/transcript model+thinking, `read` + `edit` calls, zero `write` tool calls, no bash content-read/mutation bypass (`cat/head/tail/sed/grep` on sources, shell writes), no untracked files, and a non-empty diff. Invalid/noncompliant runs are listed with reasons and excluded from arm aggregates; errors from invalid runs remain visible in that list.
  - **Correctness gate:** hidden probe pass **and** worker `node --test` pass (both stored in logs); task1 probe/prompt require preserving `clamp`'s `min > max` error and exact `Median: 25.00`.
  - **Primary behavioral metrics:** `unnecessaryPostEditRereads` — successful `read` calls on a file after an edit to that file whose returned anchors are **all already served** (no new anchor; includes `windows`/`limit`, split full/windowed; reads returning new anchors are justified and excluded). Also reported: any reread calls, `anchorErrors` by code (`E_MALFORMED_ANCHOR`, `E_UNKNOWN_ANCHOR`, `E_FOREIGN_ANCHOR`, `E_STALE_ANCHOR`), `E_BAD_PAYLOAD`, `E_BATCH_ABORT`, and edit rejections/rate.
  - **Secondary:** parallel violations, turns median/max, input/output/cache/reasoning/total tokens, cost, per-code error breakdown, `#182` duplicate-line diagnostic, per-run model/thinking and probe/worker status.
- `transcripts/<task>-<arm>-<rep>.jsonl` — raw `pi` session JSONL transcripts (actions, tool results with served-row details, model/thinking events).
- `diffs/<task>-<arm>-<rep>.patch` — blinded `git diff` of each worker's resulting repository state.

**Proof standards:**
- Drive the real `pi` CLI with the bundled extension (`dist/index.js`); never mock tool calls or inspect internal unit tests as a substitute.
- Require correctness and tool-contract validity non-inferior before interpreting behavior.
- **Power:** the previous identical-arm control showed ~9.5-point swing at n=6/arm; treat small runs as inconclusive. Current reread rates need roughly **≥30 matched pairs per arm** (e.g. 2 models × 3 tasks × 5 reps) for a ~1/run reduction at 80% power. Pre-register one primary endpoint, report paired deltas + CIs stratified by model/task, and never use the retired blended point score.
- For prompt iterations, test both `opencode-go/deepseek-v4.1-flash` and `opencode-go/muse-ember-1.1` with identical model/thinking arms and keep prompt/schema/code ablations isolated.

## Cleanup

Always run cleanup after scoring (and after any failed or aborted run):

```bash
node .agents/skills/verify-tool-prompts/scripts/ablate.mjs cleanup --run-id "$RUN_ID"
```

Cleanup unregisters ONLY agents in `--group pbe-verify-$RUN_ID` and `pbe-orch-$RUN_ID`, closes ONLY their stored Rex block IDs (never kills by process name), and deletes `/tmp/pbe-prompt-verify-$RUN_ID/`. It never deletes `tmp/prompt-verify-evidence/$RUN_ID/`. Confirm evidence survives after cleanup:

```bash
ls -la "tmp/prompt-verify-evidence/$RUN_ID"
```

## Helpers

- [scripts/ablate.mjs](scripts/ablate.mjs) (executable) — single CLI wrapping all five phases:
  - `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs doctor [--model <id>]`
  - `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs prepare --run-id <id> [--baseline <ref>] [--evidence-dir <dir>]`
  - `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs launch --run-id <id> --task <task1|task2|task3> --model <id> --thinking <level> [--reps <n>] [--arms <baseline,candidate>] [--orch <name>]`
  - `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs score --run-id <id> [--evidence-dir <dir>]`
  - `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs cleanup --run-id <id> [--orch <name>]`
