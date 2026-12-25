<p align="center">
  <img src="assets/banner.svg" alt="pi-better-edit banner" width="640">
</p>

<h1 align="center">pi-better-edit</h1>
<p align="center">
  <strong>Hash-anchored file editing for &pi;.<br>
  Powered by (File, Content)-Addressed Line-Identity MVCC &mdash; no line numbers, no re-typing old code, and fail-closed on contested edits.<br>
  Leases survive format passes; substituted invisible code points are named in the reply.</strong>
</p>

<p align="center">
  <a href="#system-architecture"><img src="https://img.shields.io/badge/architecture-MVCC_v2-blue?style=flat" alt="MVCC v2"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/quick_start-30s-brightgreen?style=flat" alt="quick start 30s"></a>
  <a href="https://www.npmjs.com/package/pi-better-edit"><img src="https://img.shields.io/npm/v/pi-better-edit?color=crimson" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/pi-better-edit"><img src="https://img.shields.io/npm/dm/pi-better-edit?color=blue" alt="npm downloads"></a>
  <a href="docs/reference/benchmarks.md"><img src="https://img.shields.io/endpoint?url=https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark/resolve/main/badges/pi-better-edit.json&style=flat" alt="Explicit Edit Benchmark (98.6%)"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-red.svg" alt="MITNC-1.1 License"></a>
</p>

<p align="center">
  <a href="#core-philosophy">Core Philosophy</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#tools">Tools</a> •
  <a href="#configuration">Config</a> •
  <a href="#features">Features</a> •
  <a href="#multi-session-support-mvcc">MVCC</a> •
  <a href="#system-architecture">Architecture</a> •
  <a href="#errors-and-warnings">Errors & Warnings</a> •
  <a href="#comparison">Comparison</a> •
  <a href="#documentation">Docs</a>
</p>

---

## Core Philosophy

Context tokens and attention are scarce; host CPU (hashing, diffing, alignment) is cheap. `str_replace` forces the model to echo unchanged code ($O(S + R)$ output tokens), while line numbers break after every insertion above the target.

`pi-better-edit` moves coordinate tracking and verification to the host runtime:

- **$O(R)$ Edit Payloads:** The model emits two 4-character anchors (`anchor_from`, `anchor_to`) plus replacement text, never old code.
- **Zero-Token Auto-Rebase:** Exterior edits, git checkouts, and token-free formatter passes rebase locally via $O(m \log m)$ Patience LIS alignment with a bounded DP fallback (0 retries, 0 tokens).
- **Fail-Closed Reject-and-Serve:** Contested same-file spans (`[E_STALE_RANGE]`, `[E_UNVERIFIED_RANGE]`) abort without writing and return fresh on-disk rows with valid leases for 1-turn recovery (`test/e2e/tool-battery.test.ts`). *Batch exception:* if an earlier item already mutated the uncommitted working buffer, a later refusal renders rowless and grants no leases. It preserves the prior served record and names the current-file lines an anchored read would serve.

### Empirical Grounding

- **Token savings:** Paired experiments on line-anchored feedback reported 22% (Claude Opus) to 58% (Claude Sonnet) fewer generated tokens, and 24%–80% on files of 100+ lines ([Lamberti 2026, arXiv:2607.12713](https://arxiv.org/abs/2607.12713)).
- **Attention preservation:** Shorter tool outputs avoid flooding context with echoed code ("Lost in the Middle", Liu et al. 2023).
- **Tokenizer stability:** Subword tokenizers drift across whitespace and line-number prefixes ([TokDrift, arXiv:2510.14972](https://arxiv.org/abs/2510.14972)). Base62 4-character anchors separated by `│` (U+2502) tokenize consistently across model families ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)).

---

## Quick Start

### Install

Install as an extension in [`pi`](https://pi.dev):

```bash
# From npm (recommended)
pi install npm:pi-better-edit

# From GitHub
pi install git:github.com/Rianico/pi-better-edit

# From a local checkout
pi install ./local-package
```

`pi` detects and activates `pi-better-edit` on startup with no configuration required.

| Requirement | Supported Version |
| :--- | :--- |
| **Node.js** | &ge; 24.0.0 (`.nvmrc`: 26) |
| **@earendil-works/pi-coding-agent** | &ge; 0.75.0 (peer dependency) |

### 30-Second Workflow

**1. Read a file.** `read` prefixes each line with a 4-character base62 anchor and grants session leases:

```text
ve7x│function calculateTotal(items: CartItem[]): number {
szJx│  let total = 0;
kQmx│  for (const item of items) {
m2zX│    total += item.price;
d2xX│  }
p9rX│  return total;
a1bX│}
```

**2. Edit by anchor range.** Emit only bare anchors, explicit placement (`at`), and new text:

```json
{
  "file": "src/cart.ts",
  "edits": [
    {
      "anchor_from": "szJx",
      "anchor_to": "m2zX",
      "at": "in-place",
      "text": "  let total = items.reduce((sum, item) => sum + item.price, 0);"
    }
  ]
}
```

**3. Chain from the diff.** Responses return a diff with newly leased anchors, so follow-up edits need no re-read:

```text
-szJx│  let total = 0;
-kQmx│  for (const item of items) {
-m2zX│    total += item.price;
+w4kQ│  let total = items.reduce((sum, item) => sum + item.price, 0);
 d2xX│  }
```

Any removed row this session never served renders with a blank anchor gutter (`-    │...`) so the diff never advertises an unleased anchor. Behavior for unserved interior lines is controlled by [`edit.span_mode`](#span-mode).

---

## Tools

`pi-better-edit` registers three tools that replace pi's default file manipulation flow:

### `read`

Returns file lines as `HASH│content` with session-keyed leases:

```typescript
read({
  file: "src/index.ts",
  windows?: [                           // Up to 16 slices (ignored in "outline" mode)
    { offset: 1, limit: 100 },          // Defaults: offset=1, limit=100
    { around_anchor: "kQmx", radius: 10 } // Default radius: 10
  ],
  mode?: "served"                       // "served" (default) | "verbatim" | "outline"
})
```

- **Modes:** `served` (default) returns leased `HASH│content` rows; `verbatim` returns raw text with no anchors; `outline` serves symbol declaration lines as leased point anchors for orientation in large files and ignores `windows`.
- **Multiple windows:** Overlapping windows collapse to one served row per line. Every returned row receives an active lease, enabling one batched `edit` across distant parts of a file.
- **Large-line protection:** Lines exceeding pi's `DEFAULT_MAX_BYTES` (50 KB) render as unservable placeholders.
- **Codemode:** On hosts with structured tool results, `await tools.read({ file })` resolves to the first text block for text-only output, or `{ type: "image", data, mimeType, note }` for images (passable to `image()`).

### `edit`

Applies single or atomic batched edits (up to 32 items per call):

```typescript
edit({
  file: "src/index.ts",
  edits: [
    {
      anchor_from: "szJx",
      anchor_to: "szJx",
      at: "in-place",                   // required: "in-place" | "before" | "after"
      text: "  const maxRetries = 5;"
    }
  ],
  mode?: "general",                     // "general" (default) | "literal"
  dry_run?: false                       // Validate and preview diff without writing or updating leases
})
```

#### Edit Payload Contract

Each edit item carries a flat object with **exactly one payload** (`text` or `text_ref`; supplying both or neither is refused, naming the offending keys):

| Item key | Values | Contract |
| :--- | :--- | :--- |
| `anchor_from` / `anchor_to` | bare 4-char anchors | Inclusive target range; both boundary lines are touched. |
| `at` (required) | `"in-place"` \| `"before"` \| `"after"` | Placement relative to the resolved range — omitted or null is refused. `"before"`/`"after"` insert at the boundary and require a single-line target. The underscore spelling `"in_place"` is refused — the canonical spelling is `"in-place"`. |
| `text` | string | Bare file content (`\n` joins lines). `""` deletes the range when `at` is `"in-place"`. With `"before"`/`"after"`, empty `text` does NOT delete: it writes nothing and reports `[W_NOOP_INSERT]` as a no-op. |
| `text_ref` | `{ anchor_from, anchor_to, file?, mode }` | Bytes of a served span bounded by two anchors. `mode` is **required** (never inferred): `"copy"` re-inserts the span and keeps the source; `"cut"` additionally retires it. `file` may name another served file — a **foreign-source copy** (never called "cross-file" here; that term named a dropped multi-file batching idea). Both modes work on foreign files; a foreign `cut` commits insert and retirement as one correlated transaction. |

#### EOF & Trailing-Newline Rule

`at: "after"` on the final anchor splices after the last line's content and before the file's existing trailing newline (if any). `text` splits literally on `\n`, so a trailing `\n` adds an empty line rather than acting as a line terminator:

- Terminated file (`a\nb\n`) + `after` + `text: "P"` &rarr; `a\nb\nP\n` (no blank line).
- Unterminated file (`a\nb`) + `after` + `text: "P"` &rarr; `a\nb\nP`.
- `text: "P\n"` terminates an unterminated file (`a\nb\nP\n`) but adds a blank line to a terminated file (`a\nb\nP\n\n`).

Pinned in [test/core/hashline.placement.test.ts](test/core/hashline.placement.test.ts) and [test/tools/edit.eof-contract.test.ts](test/tools/edit.eof-contract.test.ts).

#### Span Verification

Before writing, every `edit` checks the target span's **interior** lines against the served record. See [`edit.span_mode`](#span-mode) for `hint` (default) vs `strict` handling of unserved interior rows.

#### Example Items

- **Replace:** `{ anchor_from: "a1bX", anchor_to: "c3dX", at: "in-place", text: "new code" }`
- **Delete:** `{ anchor_from: "a1bX", anchor_to: "c3dX", at: "in-place", text: "" }`
- **Insert:** `{ anchor_from: "kQmx", anchor_to: "kQmx", at: "after", text: "// note" }`
- **Copy span:** `{ anchor_from: "m2zX", anchor_to: "m2zX", at: "in-place", text_ref: { anchor_from: "d2xX", anchor_to: "d2xX", mode: "copy" } }`
- **Cut span:** `{ anchor_from: "m2zX", anchor_to: "m2zX", at: "in-place", text_ref: { anchor_from: "d2xX", anchor_to: "e5vX", mode: "cut" } }`
- **Foreign-source cut:** `{ anchor_from: "m2zX", anchor_to: "m2zX", at: "in-place", text_ref: { anchor_from: "g7tX", anchor_to: "h3sX", file: "src/helper.ts", mode: "cut" } }`

### `undo_last_edit`

Restores the previous content at the effective EOL recorded by the edit, plus the original anchors. A pre-edit mixed-EOL pattern is not restored; correlated foreign-source cuts revert byte-exactly.

```typescript
undo_last_edit({ path: "src/index.ts" })
```

- Backed by snapshot-pinned undo records in SQLite; survives restarts.
- Fails closed with `[E_UNDO_STALE]` if the file changed or was deleted after the last edit.

---

## Configuration

Settings use two separate roots ([ADR-0005](docs/adr/0005-store-janitor-two-root-lifecycle.md)):

1. **Settings root:** `${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/pi-better-edit/settings.json` (global) or `.pi/agents/pi-better-edit/settings.json` (project).
2. **State root:** `${XDG_STATE_HOME:-~/.local/state}/pi-better-edit/` (relative `$XDG_STATE_HOME` counts as unset). Holds `hash-store.sqlite`, legacy `hash-store.json`, `diagnostics.log`, and `selection-range.log`.

Set `PI_BETTER_EDIT_CONFIG_DIR=/path/to/dir` to place settings at `<dir>/settings.json` and state at `<dir>/state/`. Precedence per key: **env &gt; project &gt; global &gt; default**. Invalid values at a rung are ignored and fall through.

### Settings Reference

Schema: [schemas/pi-better-edit.json](schemas/pi-better-edit.json).

| Key | Values | Default | Env Override |
| :--- | :--- | :--- | :--- |
| `eol` | `AUTO` \| `LF` \| `CRLF` \| `CR` | `AUTO` | `PI_BETTER_EDIT_EOL` |
| `edit.span_mode` | `hint` \| `strict` | `hint` | `PI_BETTER_EDIT_SPAN_MODE` |
| `read.selectionRange` | `on` \| `off` | `on` | `PI_BETTER_EDIT_READ_SELECTION_RANGE` |
| `bash.view` | `on` \| `off` | `on` | `PI_BETTER_EDIT_BASH_VIEW` |
| `bash.multiFile.maxFiles` | integer `2`–`10` | `10` | — |
| `bash.multiFile.maxRows` | integer `1`–`2000` | `2000` | — |
| `lens.bridge` | `auto` \| `on` \| `off` | `auto` | `PI_BETTER_EDIT_LENS_BRIDGE` |
| `store.janitor` | `on` \| `off` | `on` | `PI_BETTER_EDIT_STORE_JANITOR` |
| `store.janitorIntervalMs` | integer &ge; `1` | `86400000` | `PI_BETTER_EDIT_STORE_JANITOR_INTERVAL_MS` |
| `store.janitorBatchSize` | integer &ge; `1` | `64` | `PI_BETTER_EDIT_STORE_JANITOR_BATCH_SIZE` |

### Line Endings

Every `edit` writes one **effective EOL** ([ADR-0019](docs/adr/0019-eol-rewrite-normalized-undo-and-the-eol-config.md)): a forced `eol` value wins; `AUTO` picks the file's dominant terminator (ties: `LF` &gt; `CRLF` &gt; `CR`), or the OS default (`\r\n` on Windows, `\n` elsewhere) when none exist.

- Mixed-EOL files append one read warning after the rows: `[W_MIXED_EOL] Mixed EOL: 2 CRLF, 1 LF. All edits normalize to CRLF (file).`
- Edits that alter pre-image terminator bytes emit `[MODEL] [W_EOL_REWRITTEN] EOL normalized to <target> (<source>): N terminators changed. Undo restores normalized content.` New lines' terminators are not counted.
- `undo_last_edit` restores at the effective EOL, not the pre-edit mixture. `write` is untouched. `.editorconfig` is not read.

### Span Mode

`edit.span_mode` is case-sensitive (`hint` or `strict`) and controls unserved **interior** lines between two valid boundary anchors:

- **`hint` (default):** Applies the edit, renders unserved removals with blank gutters (folded markers include the unserved count, e.g. `[12 lines deleted (3 unserved)]`), and emits `[MODEL] [W_UNSERVED_INTERIOR]` naming replaced count, unserved count, and exact line runs.
- **`strict`:** Refuses before writing, rowless, with `[MODEL] [E_UNSERVED_RANGE]` naming the path, counts, and unserved file lines. Read those lines, then retry.
- Boundary anchors are unaffected: missing/retired boundaries fail closed regardless of span mode.

### Slash Commands

```text
/pi-better-edit                                              # Interactive settings overlay (alias: settings)
/pi-better-edit bash-view [on|off|status] [project|global]   # Alias: bash
/pi-better-edit bash-view multi-file [status | max-files N | max-rows N] [project|global]
/pi-better-edit lens [auto|on|off|status] [project|global]
```

Headless hosts receive structured status text showing effective values, winning rung, file values, and env overrides.

---

## Features

### Formatter Insensitivity

Anchors derive from raw line bytes ([ADR-0013](docs/adr/0013-anchor-identity-derives-from-raw-bytes.md)), so a formatter changes anchor spellings. **What survives is the lease**: it binds your served anchor to the line's immutable `line_id`, and rebase aligns snapshots with the **trim-only** canon digest (leading and trailing runs of the frozen 28-code-point whitespace class from [ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)). Interior whitespace changes break the canon digest and fail closed.

| Rewrite between `read` and `edit` | Outcome |
| :--- | :--- |
| Leading/trailing whitespace or indentation change | Applied with pre-rewrite anchor |
| Lines inserted or deleted above target | Applied with pre-rewrite anchor |
| Leading/trailing `NBSP` (U+00A0) &rarr; space | Applied with pre-rewrite anchor |
| Interior whitespace or `NBSP` &rarr; space | `[E_TARGET_LOST]`, file untouched |
| `ZWSP` (U+200B) &rarr; space | `[E_TARGET_LOST]`, file untouched |
| Token change on target line | `[E_TARGET_LOST]`, file untouched |

### Invisible-Codepoint Disclosure

When an edit's replaced span removes a code point in the frozen disclosure set, `edit` adds a separate caret sub-row beneath the byte-faithful `-` row ([ADR-0009](docs/adr/0009-invisible-codepoint-disclosure-lives-on-the-edit-path.md)):

```text
-SrkL│const s = "a b";
     │            ▲ [col 13: U+00A0 NO-BREAK SPACE removed]
+AAAA│const s = "a b";
```

The `-` row carries a no-break space (`U+00A0`); the `+` row carries an ASCII space. Edits always apply (post-hoc disclosure, not a blocker). `-`, `+`, and context rows stay byte-faithful so pastes remain safe. The read path reports non-printable controls without adding this disclosure ([ADR-0010](docs/adr/0010-the-line-canon-stays-a-pure-function-of-one-line.md)).

### Selection-Range Note

Windowed `read` pages append one clause to the page header naming up to three enclosing structural blocks around the window's **first line**, instead of widening the read ([ADR-0014](docs/adr/0014-anchor-the-selection-range-note-on-a-point-not-a-range.md)):

```text
[app.py (lines 250-264 of 2698 total; in class Flask > method parse_args (span 230-290))]
```

- Uses `starts in` when a window crosses out of its enclosing block; omitted on whole-file reads, declined lookups, and failed lookups.
- Degrades by source: code symbols (LSP `SymbolKind` plus `arrow`, `impl`, `trait`, `typeAlias`), Markdown headings (title), or paragraphs (extent only).
- Multi-window pages print the note once per distinct chain. Failed lookups log to `selection-range.log` in the state root.
- Controlled by `read.selectionRange` (retired `read.expansion` is ignored). Measure impact with `pnpm run replay` ([selection-note-replay.md](docs/agents/selection-note-replay.md)).

### Bash View Interception

Pure file views and searches (`cat`, `cat -n`, `nl -ba`, `head`, `tail`, `sed -n`, `grep`, `rg`) swap raw stdout for leased `HASH│content` rows under `[Bash view: <file> (...)]`, so the next `edit` needs no re-read ([ADR-0006](docs/adr/0006-ast-guarded-bash-view-interception.md)). `rg --files` emits an existence-checked path list with no anchors or leases.

- Supports display tails (`cat -A`, `cat -vet`, `od -c`, `xxd`, `hexdump -C`), context flags (`grep -A/-B/-C`, `rg -C`), and verified compound chains with inert count tails.
- Standalone multi-file views (`cat FILE…`, `cat -n FILE…`, `nl -ba FILE…`, `sed -n RANGE FILE…`) default to caps of 10 files and 2,000 rows (`bash.multiFile.*`).
- Pipelines with transforms, unverified compounds, errors, truncated output, and commands writing to stderr pass through unchanged.

### `pi-lens` Interoperability

Every served and mutated path (reads, bash views, diffs, reject-and-serve rows, `write` calls) mirrors into `pi-lens:io-bridge` when present, satisfying [`pi-lens`](https://github.com/apmantza/pi-lens) read-before-edit checks with zero extra reads.

---

## Multi-Session Support (MVCC)

- **Session-keyed leases:** `served_leases` keys authority by `(session_id, file_path, anchor)` using `ctx.sessionManager.getSessionId()`.
- **No cross-session authority:** Session B cannot use Session A's anchors (`[E_UNKNOWN_ANCHOR]` or `[E_FOREIGN_ANCHOR]`).
- **Safe concurrent shifts:** Disjoint edits by another session auto-rebase; overlapping edits fail closed with `[E_STALE_RANGE]` and fresh rows.
- **Restart continuity:** Resuming a session (`pi -c`) preserves its session ID and leases.

> [!WARNING] Concurrency Recommendation
> MVCC prevents corruption inside a shared workspace, but concurrent coding agents editing the same files still risk merge churn and intermediate-state races. Prefer **isolated `git worktree` checkouts** per agent.

---

## System Architecture

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ STORAGE TIER                                                               │
│ src/hash-store.ts, src/snapshot-store/, src/snapshot-lineage.ts            │
│ - file_snapshots: CAS snapshots + packed lineage BLOB + stat_key           │
│ - line_id_counters: monotonic line_id allocator per path                   │
│ - served_leases: (session_id, file_path, anchor) lease authority           │
│ - file_undo: snapshot-pinned undo records (survive restarts)               │
│ - cut_intent: recovery log for correlated foreign-source cut transactions  │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │
┌────────────────────────────────────▼───────────────────────────────────────┐
│ SESSION TIER                                                               │
│ src/served-session/session.ts                                              │
│ - Grants leases on read, diff, write auto-read, and bash view paths        │
│ - Keeps leases read-only during resolution; upserts atomically on re-serve │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │
┌────────────────────────────────────▼───────────────────────────────────────┐
│ RESOLUTION & REBASE TIER                                                   │
│ src/hashline/lease-resolve.ts, src/served-session/serve-render.ts          │
│ - On-demand CAS materialization from disk                                  │
│ - Patience LIS alignment (O(m log m)) with bounded DP fallback             │
│ - Minimal-displacement tie-breaking and interior span verification         │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │
┌────────────────────────────────────▼───────────────────────────────────────┐
│ MUTATION TIER                                                              │
│ src/mutation-engine/pipeline.ts, src/hashline/apply.ts                     │
│ - Working buffer for multi-item batch delta rebasing                       │
│ - Atomic WAL commit of snapshot lineage and updated leases                 │
│ - Fail-closed reject-and-serve intercepts                                  │
└────────────────────────────────────────────────────────────────────────────┘
```

### Anchor Generation

1. **Raw-byte identity:** Anchors hash raw line bytes ([ADR-0013](docs/adr/0013-anchor-identity-derives-from-raw-bytes.md)). The trim-only canon digest ([ADR-0002](docs/adr/0002-tokenizer-stable-4-character-anchors-canon-v3.md)) handles alignment and verification (`pairSnapshots`, drift, served-row echo scan).
2. **xxHash32 & base62:** Lines hash with path-seeded xxHash32 into 4-char base62 strings (`A-Za-z0-9`). All-digit spellings are reserved to avoid confusion with line numbers, leaving $62^4 - 10^4 = 14,766,336$ usable anchors per file.
3. **Coprime probing:** Collisions probe with stride $62^2 + 62 + 1 = 3,907$, guaranteeing unique anchors across every line of a file.

### Store Lifecycle

`AgentSessionRuntime.dispose()` emits `session_shutdown`, runs the janitor pass, truncates the WAL, and closes `hash-store.sqlite` once the last session detaches (persisted leases, snapshots, and undo records remain intact; teardown never creates the database). Hosts calling raw `AgentSession.dispose()` emit no `session_shutdown` and must `await releaseHashStore({ force: true })` from the package root ([ADR-0020](docs/adr/0020-session-scoped-store-attachment-and-detachment.md)).

---

## Errors and Warnings

Rejections return `[E_*]` codes with zero disk writes; range rejections attach machine-readable `details.cause` values (`retirement`, `never-served`, `served-range staleness`, `anchor staleness`, `served span`). Exactly three codes emit runtime `Options:` lists (`[E_SUSPICIOUS_TEXT]`, `[E_BATCH_ABORT]`, `[E_UNDO_UNAVAILABLE]`); all others report facts only. Full contract: **[Error and Warning Contract](docs/reference/error-and-warning-contract.md)**.

### Domain Rejections (`[E_*]`)

| Category | Codes | Summary |
| :--- | :--- | :--- |
| **Payload & Anchor Syntax** | `[E_BAD_PAYLOAD]`, `[E_MALFORMED_ANCHOR]` | Invalid schema/fields, or anchor is not a bare 4-char base62 token. |
| **Leases & Line Identity** | `[E_UNKNOWN_ANCHOR]`, `[E_FOREIGN_ANCHOR]`, `[E_STALE_ANCHOR]`, `[E_TARGET_LOST]` | Anchor unserved for this session/file, retired, or unresolvable. |
| **Span Verification** | `[E_STALE_RANGE]`, `[E_UNVERIFIED_RANGE]`, `[E_UNSERVED_RANGE]` | Contested/retired range (reject-and-serve), or unserved interior in `strict` mode (rowless, pre-write refusal). |
| **Batch & Safety** | `[E_BATCH_ABORT]`, `[E_SUSPICIOUS_TEXT]`, `[E_NOOP_LOOP]`, `[E_EMPTY_RANGE]` | Overlapping batch spans, echoed `HASH│` prefix in replacement text, 3rd identical no-op, or emptying a non-empty file. |
| **Files & Encoding** | `[E_NOT_FOUND]`, `[E_ACCESS]`, `[E_UNSUPPORTED_FILE]`, `[E_LOSSY_TEXT]`, `[E_LARGE_FILE]` | Missing/unreadable path, binary/image/directory/non-UTF-8 file, lossy UTF-8, or over `SERVED_MAX_LINES` (200,000) / hash-space limit. |
| **Undo & Runtime** | `[E_UNDO_STALE]`, `[E_UNDO_UNAVAILABLE]`, `[E_UNDO_REVERT_FAILED]`, `[E_INTERNAL_INVARIANT]`, `[E_UNKNOWN]` | External edit after last write, undo persistence failure, interrupted foreign-source cut revert, invariant violation, or unexpected error. |

### Warnings (`[W_*]`)

| Tier | Codes | Summary |
| :--- | :--- | :--- |
| **Read** (pre-write, bare header) | `[W_MIXED_EOL]` | File mixes line endings; reports whole-file counts and effective EOL. |
| **Applied — `[MODEL]`** | `[W_NEVER_SERVED_SHAPE]`, `[W_SERVED_PREFIX_MISMATCH]`, `[W_NOOP_INSERT]`, `[W_EOL_REWRITTEN]`, `[W_UNSERVED_INTERIOR]`, `[W_TEXT_REF_HINT]`, `[W_INSERT_PLACEMENT_HINT]` | Anchor-shaped text written verbatim, empty `before`/`after` insert, EOL rewrite count, unserved interior in `hint` mode, or non-blocking hints for `text_ref` / `at`. |
| **Applied — `[USER]`** | `[W_REVERSED_ANCHORS]`, `[W_UNICODE_LITERAL]`, `[W_LITERAL_BYPASS]`, `[W_NOOP]` | Swapped reversed range, literal `\uDDDD` kept verbatim, `mode: "literal"` bypass, or 2nd identical no-op (3rd triggers `[E_NOOP_LOOP]`). |

---

## Comparison

| Feature | **pi-better-edit v2** | @oh-my-pi/hashline | `str_replace` |
| :--- | :--- | :--- | :--- |
| **Addressing** | 4-char `(file, content)`-addressed anchors | File tag + line numbers | Verbatim code strings |
| **Line identity** | Immutable MVCC `line_id` | Line numbers | Text match only |
| **Exterior shifts** | Auto-rebases (0 tokens, 0 retries) | Model recalculates line numbers | Fails if context shifts |
| **Formatter pass** | Lease-backed survival on token-free rewrites | Line numbers shift | Context match breaks |
| **Duplicate lines** | Collision-resolved unique anchors | Position-based indexing | Can match wrong occurrence |
| **Concurrent drift** | Fail-closed reject-and-serve | Tag mismatch refusal | Silent overwrite or mismatch |
| **Batching** | Atomic, up to 32 items | Patch preflight | One edit per call |
| **Undo** | Persists across restarts (SQLite) | In-memory | In-memory |
| **Session isolation** | Session-keyed (`served_leases`) | Process-global | Process-global |
| **CI test battery** | 27 deterministic scenarios (`test/e2e/tool-battery.test.ts`) | — | — |

See **[Benchmarks & Edge-Case Evaluation](docs/reference/benchmarks.md)** for benchmark datasets and edge-case matrices, and **[Selection-Range Note Replay](docs/agents/selection-note-replay.md)** for `pnpm run replay` measurement methodology.

---

## Documentation

- **[docs/README.md](docs/README.md):** Full roadmap of specs, ADRs, references, and research articles.
- **[GLOSSARY.md](GLOSSARY.md):** Ubiquitous domain terminology.
- **[docs/spec/content-addressed-line-identity-mvcc.md](docs/spec/content-addressed-line-identity-mvcc.md):** Formal MVCC specification.
- **[docs/reference/performance-measurement.md](docs/reference/performance-measurement.md):** Instruction/cycle benchmarking guide.
- **[CONTRIBUTING.md](CONTRIBUTING.md):** Development workflow, commits, and PR guidelines.

## License

[MITNC-1.1 (MIT + No Capture)](LICENSE) — source-available, not OSI open source. `NC` means No Capture (not NonCommercial): commercial use is free for everyone except Excluded Parties as defined in Section 2(a) of the license.

## Acknowledgments

- [**Can Bölük**](https://stencil.so/blog/the-harness-problem) for *The Harness Problem*.
- [**@oh-my-pi**](https://github.com/can1357/oh-my-pi) by can1357 for pioneering the hashline patch concept.
- [**pi-hashline-edit-pro**](https://github.com/YuGiMob/pi-hashline-edit-pro) by YuGiMob for foundational agent extension designs.
