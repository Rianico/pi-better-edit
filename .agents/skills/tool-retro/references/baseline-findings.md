# Baseline Findings (30-Day Session Scan)

Measured on `2026-12-26` using `uv run --script scripts/scan-sessions.py --days 30 --max-examples 1` over `~/.pi/agent/sessions/` (**2,435 JSONL files**).

> Note: Error-code counts are **per tool call** (not per edit item) and are **non-additive** with friction signals (a single failing call can increment both a domain error code and a signal such as `edit:at_placement_error` or `edit:repeated_fail_same_file`). `read` `W_*` hits can include files/docs in this repo that literally quote warning codes.

## Tool Volume & Error Rates

| Tool | Calls | Errors | Rate |
| --- | ---: | ---: | ---: |
| `read` | 23,317 | 326 | 1.4% |
| `edit` | 8,044 | 654 | 8.1% |
| `undo_last_edit` | 13 | 2 | 15.4% |
| `bash` | 61,691 | 1,343 | 2.2% |

Note: `bash` also recorded **5,848** `[Bash view: ...]` interceptions (shell reads intercepted by `pi-better-edit`).

## Top Domain Error Codes (per tool call)

| Key | Count | Example (anonymized) |
| --- | ---: | --- |
| `read:E_NOT_FOUND` | 122 | `File not found: src/core/session.ts.` |
| `edit:E_UNKNOWN_ANCHOR` | 118 | `test/core/scratch-sim-456.test.ts has not served the anchor ...` |
| `read:E_BAD_PAYLOAD` | 103 | `Read request field "windows[0].offset" must be a positive integer.` |
| `edit:E_MALFORMED_ANCHOR` | 88 | `The anchor "resolveSnapshotLineageRangeBytes," is not valid` |
| `edit:E_BAD_PAYLOAD` | 49 | `Field "at" ("after") requires a single-line target span: the anchors resolve to lines 9-10.` |
| `edit:E_FOREIGN_ANCHOR` | 32 | `the anchor "yBCS" was served for .../src/edit-undo.ts, not for .../src/hash-store.ts` |
| `edit:E_BATCH_ABORT` | 31 | `its span (lines 230-250) overlaps edit[1] (lines 237-240)` |
| `edit:E_STALE_RANGE` | 20 | `line 162 in src/hashline/hash-identity.ts no longer resolves` |
| `edit:E_TARGET_LOST` | 13 | Target line identity no longer resolves after external edit |
| `read:E_UNSUPPORTED_FILE` | 12 | `Path is a directory: src/` |
| `edit:E_SUSPICIOUS_TEXT` | 12 | Replacement text triggered safety check |
| `edit:E_UNDO_UNAVAILABLE` | 6 | No undo history available for target file |

## Top Steering Warning Codes (`W_*`)

| Key | Count | Notes |
| --- | ---: | --- |
| `edit:W_TEXT_REF_HINT` | 267 | Large/copied replacement could use `text_ref` |
| `edit:W_INSERT_PLACEMENT_HINT` | 184 | Edit could use explicit insertion placement (`at`) |
| `edit:W_UNSERVED_INTERIOR` | 55 | Range edit touched unserved interior lines |
| `edit:W_NOOP_INSERT` | 32 | Insert produced no effective change |
| `edit:W_REVERSED_ANCHORS` | 24 | `anchor_from`/`anchor_to` supplied in reverse order |
| `edit:W_EOL_REWRITTEN` | 10 | Line endings rewritten on edit |
| `edit:W_NEVER_SERVED_SHAPE` | 7 | Anchor shape never served in current session |

(`read` also reported `W_UNSERVED_INTERIOR` 51, `W_EOL_REWRITTEN` 50, `W_MIXED_EOL` 45, `W_PROMPT_DIVERGED` 40 — verify whether emitted by `read` or quoted inside read files before acting.)

## Friction & Design Signals (non-additive)

| Signal | Count | Notes |
| --- | ---: | --- |
| `bash:view_interception` | 5,848 | Shell reads intercepted with `[Bash view: ...]` |
| `read:omitted_window_byte_capped` | 348 | Omitted-window read hit `; stopped at ...` byte cap |
| `read:offset_without_limit` | 172 | Caller passed `offset` without explicit `limit` |
| `edit:repeated_fail_same_file` | 75 | 2+ consecutive edit failures on the same normalized path (overlaps error codes) |
| `read:schema_rejection` | 62 | e.g., `windows.0.around_anchor: expected at most 4 characters` |
| `read:window_warning_anchor_not_found` | 59 | `[Window warning: Anchor '...' not found; window omitted]` |
| `read:no_symbols_found` | 43 | `[No symbols found.]` in outline mode (e.g., `.patch` files) |
| `edit:dry_run_call` | 42 | `dry_run: true` calls (`edit:dry_run_error`: 15, 35.7%) |
| `edit:at_placement_error` | 30 | Subset of `edit:E_BAD_PAYLOAD`: `at: "after"`/`"before"` on multi-line span |
| `read:omitted_limit_chunked` | 22 | Omitted-window read without `stopped at` |
| `edit:hash_bar_in_text` | 19 | Line-start `HASH│` copied into edit replacement text |
| `edit:dry_run_error` | 15 | Subset of `edit:dry_run_call` that errored |
| `read:around_anchor_with_window` | 9 | Nested `windows[]` item mixing `around_anchor` with `offset`/`limit` |
| `edit:hash_bar_in_anchor` | 2 | `HASH│` pasted into `anchor_from`/`anchor_to` |
| `undo_last_edit:refused_or_failed` | 2 | `No undo history for ...` |
| `read:window_warning_outline_ignored` | 1 | `[Window warning: caller windows ignored in outline mode]` |
| `edit:schema_rejection` | 1 | `edits: expected at most 32 items` |

## Top Candidate Design Gaps (Highest-Level Fix)

| # | Class | Count (non-additive) | Owner | Target Level | Proposed Fix |
| --- | --- | --- | --- | --- | --- |
| 1 | `read` `windows` validation (`offset <= 0`, `around_anchor` shape/mixing) | `E_BAD_PAYLOAD` 103; `schema_rejection` 62; `around_anchor_with_window` 9 | `tool` | Level 2 (Diagnostics/schema) | Split by field: check why `offset: 0` slips through (e.g., 0-indexed caller assumption) and whether error text should suggest `offset: 1`; keep `around_anchor` mutually exclusive with `offset`/`limit` inside `windows[]` with a targeted diagnostic naming the valid shape. |
| 2 | `edit` `E_MALFORMED_ANCHOR` & `E_UNKNOWN_ANCHOR` | `E_UNKNOWN_ANCHOR` 118; `E_MALFORMED_ANCHOR` 88; `E_FOREIGN_ANCHOR` 32 | `tool` | Level 2 (Diagnostics) | Sub-classify `E_MALFORMED_ANCHOR` (symbol name passed as anchor vs. `HASH│` paste vs. length error). `E_FOREIGN_ANCHOR` already names both files; focus changes on unguided cases (e.g., symbol-name input hinting to call `read` with `outline` or `around_anchor`). |
| 3 | `edit` `at` placement with multi-line spans | `at_placement_error` 30 (subset of `E_BAD_PAYLOAD` 49) | `tool` | Level 1 or 2 (Contract/schema) | Decide whether `at: "after"`/`"before"` should operate on the range boundary (`end`/`start` line) or stay single-line with a schema note and exact single-anchor suggestion. |
| 4 | `read` outline mode on non-symbol files | `no_symbols_found` 43 | `tool` | Level 1/2 (Substrate/diagnostics) | On non-symbol files (e.g., `.patch`), return or hint a concrete `offset`/`limit` fallback instead of only `[No symbols found.]`. |
| 5 | `read` missing `around_anchor` warnings | `window_warning_anchor_not_found` 59 | `tool` | Level 2 (Diagnostics) | Echo whether the file changed since last read or the anchor was never served, so the caller picks the right re-read instead of retrying the same anchor. |
| 6 | High-frequency `edit` steering hints | `W_TEXT_REF_HINT` 267; `W_INSERT_PLACEMENT_HINT` 184 | `tool` | Level 2 or 3 (Eval/audit) | Audit whether agents actually act on these hints or ignore them; keep only hints that change subsequent calls, and promote mechanical repeats up the ladder. |
