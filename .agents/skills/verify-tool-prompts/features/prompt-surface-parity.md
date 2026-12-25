# Prompt surface parity

Prompt surface parity verifies that the three generated edit prompt files mirror `src/payload-contract.ts`, that shipped prompt files respect the ADR-0021 literal ban and small-model char budget, and that the extension bundle builds without inlining dependencies. `prompts/read.md`, `prompts/read-snippet.md`, and `prompts/undo-last-edit*.md` are **file-is-source** (not mirrors of `payload-contract.ts`).

## Sub-features

- `parity-mirror` verifies `prompts/edit.md`, `prompts/edit-snippet.md`, and `prompts/edit-guidelines.md` match `EDIT_DESCRIPTION`, `EDIT_SNIPPET`, and `EDIT_GUIDELINES` modulo generator framing: a trailing `\n` for the two description/snippet files and `- ` bullets per guideline line; `test/extension/prompts.test.ts` asserts equality after `.trim()`/line parsing.
- `parity-literal-ban` scans shipped `prompts/*.md` files for `/\bliteral\b/i` and requires none; schema descriptions in `src/payload-contract.ts` may still document the evidence-gated mode.
- `parity-budget` checks `EDIT_DESCRIPTION` length: vitest asserts UTF-16 `.length < 800`; ablate's `validatePromptShow` rejects `> 800` code points; `prompts:show` prints code-point chars/spare. It also records total bytes across all 9 prompt files.
- `parity-bundle` verifies `pnpm run build` (via `scripts/build-dist.mjs`) and `pnpm run verify:dist` keep `dist/index.js` free of inlined `node_modules`; ablate bundles its isolated arms with its own duplicated `EXTERNALS` list, which must stay aligned with `build-dist.mjs`.

## How to get to it (user POV)

- Run `pnpm run prompts:show` in the repository root.
- Run `pnpm run build` / `pnpm run verify:dist` to refresh and verify `dist/index.js`.
- Run `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs doctor --model <model>` and `prepare --run-id "$RUN_ID"`.
- Preconditions include an active Rex block (`rex whoami` reports session + block), `pi` on PATH, `coord.py` at `${REX_COORD_SCRIPT:-$HOME/.agents/skills/rex-coordinator/scripts/coord.py}`, and the model present in `pi --list-models`.

## Driving it with ablate.mjs

- **Inspect served prompts.** `pnpm run prompts:show` prints `mirror   exact`, `literal  none (ADR-0021 decision 6)`, `budget   edit description 453/800 chars (347 spare)` (values vary), and the per-tool source map (`edit · constant-is-source`; `read`/`undo_last_edit · file-is-source`).
- **Run doctor.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs doctor --model <model>` must print `PASS` for `pi`, `rex`, `coord.py`, `esbuild`, `prompts:show`, and `model`. Its `prompts:show` check calls `validatePromptShow()` and therefore covers mirror parity, literal ban (`literal none`), edit-description budget (`<=800`), and total prompt bytes.
- **Prepare proof.** `node .agents/skills/verify-tool-prompts/scripts/ablate.mjs prepare --run-id "$RUN_ID" --baseline HEAD` fails hard on mirror drift, literal leakage, or edit-description budget overflow, writes `prompts-snapshot.txt` and `provenance.json` (resolved baseline SHA, baseline/candidate SHA-256 over `src/**`, `prompts/**`, `index.ts`, `package.json`, git status, node/pi versions, `editDescriptionBudget`), and fails if `editDescriptionBudget > 800`.
- **Bundle check (optional).** `pnpm run build` prints `build-dist: wrote dist/index.js...`; `pnpm run verify:dist` checks packed prompt assets.

## Gotchas

- Editing only `prompts/edit.md` without updating `src/payload-contract.ts` is not silent: runtime `src/prompts.ts` returns the TypeScript constants (ignoring the file), and `test/extension/prompts.test.ts` fails loudly. Regenerate mirrors with `scripts/generate-payload-prompts.mjs` and keep constants authoritative.
- `prompts/read-guidelines.md` and `prompts/undo-last-edit-guidelines.md` may be empty (0 bytes); `loadGuide` returns `[]`.
- The candidate hash covers `src/**`, `prompts/**`, `index.ts`, and `package.json` (not only prompts); changing any of them after `prepare` makes `score` report `candidateHashMatches: false`.
- `score` reads the scratch manifest under `/tmp/pbe-prompt-verify-<run-id>/`; run `cleanup` only after `score` or the manifest is gone.
- Literal-ban scanning covers `prompts/*.md` only; schema descriptions still contain the word `literal` for the evidence-gated mode.
