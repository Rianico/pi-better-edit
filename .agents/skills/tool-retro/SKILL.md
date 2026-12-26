---
name: tool-retro
description: >-
  Tool and repo retrospective using JSONL session logs. Mines read/edit/undo/bash
  errors and retries, then fixes recurring classes at the highest level. Use
  when auditing tool friction or repeated agent mistakes. Do not use for single
  bugs; use diagnosing-bugs.
disable-model-invocation: true
---

# Tool Retro

Turn real session-log friction into permanent fixes. Assume every contributor is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that succeeds.

## Invariants

- **Evidence before opinions:** Mine `~/.pi/agent/sessions/` first. A mistake counts as a class once it repeats at least twice.
- **Classify ownership first:** Separate **tool design gaps** (fix `pi-better-edit` source, schemas, or diagnostics) from **repo/agent steering gaps** (fix `AGENTS.md`, `prompts/`, or tests).
- **Highest level that works:** Fix each class at the top of the ladder below. Drop lower-level prose once the higher level prevents the mistake.
- **Prove the fix catches history:** Demonstrate that each new check, schema rule, or test fails on a real anonymized example from the scan.
- **No fabricated claims:** Report raw counts, exact windows, and observed examples. Mark missing evidence as unmeasured.

## Fix-at-Highest-Level Ladder

1. **Architecture or substrate:** Give each piece of state one owner and each task one supported path. Remove ambiguous modes or dead paths an agent can copy.
2. **Schema, types, or diagnostics:** Reject invalid shapes at the boundary. Emit error text that names the exact field, valid form, or recovery call.
3. **Deterministic test, lint, or CI gate:** Pin the contract with a test that fails when the behavior breaks. Keep the same command locally and in CI (`pnpm run verify`, `pnpm run audit`).
4. **Prompt or docs last:** Edit `prompts/*.md`, `AGENTS.md`, or `GLOSSARY.md` only for genuine judgment calls that no deterministic check can enforce.

## Workflow

### 1. Mine session logs

Run the bundled scanner over the target window (`--days 14` or `--days 30`, add `--tool <name>` to focus, `--json` for structured triage):

```bash
uv run --script $SKILL_DIR/scripts/scan-sessions.py --days 14 --max-examples 3
```

If auditing a specific prompt or schema change, compare its targeted window against [references/baseline-findings.md](references/baseline-findings.md) using the same `--days` window or rates normalized per 1k calls.

**Completion criterion:** Scanner exits `0`, scans `> 0` files, and reports per-tool call/error rates, domain error codes, `W_*` warning codes, friction signals, and anonymized examples.

### 2. Group into mistake classes

Cluster counts and examples into recurring classes across:

- **`read` friction:** Schema rejections, `[Window warning: ...]` (anchor misses, outline-mode overrides), `[No symbols found.]`, `E_LARGE_FILE`, omitted-window byte caps (`stopped at ...`), `offset`-only windows without `limit`, and nested `windows[]` mixing `around_anchor` with `offset`/`limit`.
- **`edit` friction:** `E_STALE_RANGE`, `E_BAD_PAYLOAD`, `HASH│` copied into `text` or `anchor_from`/`anchor_to`, `dry_run` misuse, repeated failures on the same file, `at` placement errors, and `W_*` steering warnings (`W_TEXT_REF_HINT`, `W_INSERT_PLACEMENT_HINT`, etc.).
- **`undo_last_edit` and `bash` friction:** Undo refusals (`E_UNDO_STALE`, `E_UNDO_UNAVAILABLE`) and `[Bash view: ...]` interceptions (raw redundant shell reads require manual follow-up).

Note: Error-code counts are **per tool call** and non-additive with friction signals (a single failing edit can increment both `edit:E_BAD_PAYLOAD` and `edit:at_placement_error`, or trigger `edit:repeated_fail_same_file`).

For each class, tag:

- **Owner:** `tool` (`pi-better-edit` code/contract) or `repo` (tests/steering/prompts).
- **Evidence:** Exact count, window, and 1–2 anonymized examples.
- **Root cause:** Why the agent hit the error from the surface it saw.

**Completion criterion:** Every reported class has count `>= 2`, an owner tag, and at least one anonymized example.

### 3. Pick the highest-level fix

Walk the ladder from 1 to 4 for each class:

- If `owner == tool` and the failure is a confusing API shape or silent fallback, fix it at level 1 or 2 (schema, contract, diagnostic).
- If `owner == tool` and the error is already right but unguarded against regression, fix it at level 3 (unit/contract test).
- If `owner == repo` and agents repeat a mechanical mistake, add a check or test at level 2 or 3.
- If a rule already exists in `AGENTS.md` or `prompts/` and nothing enforces it, treat it as a repeat and promote it up the ladder.
- If editing `prompts/*.md`, `src/payload-contract.ts`, or `readToolSchema` (`src/read.ts`), run `verify-tool-prompts` to confirm real model behavior improves.

**Completion criterion:** Each class maps to one target level and explains why the next level up does not apply.

### 4. Prove and report

For each implemented fix:

1. Replay the failing input or contract shape against the new check/test to confirm it fails before the fix (or catches the past mistake).
2. Run the repo gate (`pnpm run verify && pnpm run audit`).
3. Keep tool-surface changes mindful of `AGENTS.md`: recorded history stays tolerated, and deleted fields get a pinned rejection test.

Return a concise table with columns:

| Class | Count (window) | Owner | Level | Why not higher | Proof / Gate |
| --- | --- | --- | --- | --- | --- |

If a prompt/doc rule is no longer needed because a higher level enforces it, delete it in the same change.

**Completion criterion:** Every applied fix has a failing-before/passing-after check and passing repo gates; audit-only runs end with the prioritized table and no unrequested edits.

## References

- [references/baseline-findings.md](references/baseline-findings.md): Snapshot of measured `pi-better-edit` session-log errors, warning counts, and candidate fixes.
- [scripts/scan-sessions.py](scripts/scan-sessions.py): PEP 723 scanner for `~/.pi/agent/sessions/` JSONL logs (`--help` for flags).
- `retro` (`.agents/skills/retro/SKILL.md`): Repo/workflow retrospective skill when friction is outside `pi-better-edit` tools.
