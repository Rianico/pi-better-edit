# 0003. Model-Facing Payload Contracts for Read and Edit Tools

Date: 2026-10-30

## Status

Accepted

## Context

Coding agents interact with the host environment through JSON tool calls validated against provider-specific schema validators (Anthropic, OpenAI, Google Gemini, DeepSeek). Early designs suffered from transport and integration incompatibilities:
1. **Positional Tuples**: A compact tuple schema (`[anchor_from, anchor_to, text]`, [`docs/.archive_adrs/0006-compact-json-edit-payload.md`](../.archive_adrs/0006-compact-json-edit-payload.md)) failed on OpenAI and Gemini API transports, which require parameter schemas to be of type `object`.
2. **Missing Hoisted Path**: Wrapping tuples in an object `{ "edit": [...] }` omitted the top-level `path`/`file` property, crashing permission hooks and audit sidecars (e.g., `pi-permission-lsz`) that expect a top-level file identifier.
3. **Tool Fragmentation**: Providing separate tools for single replacements versus batches (`replace` vs `batch_edit`) increased agent decision overhead and duplicated verification logic.
4. **Schema Rigidity**: Declaring optional wire fields strictly non-nullable ([`docs/.archive_adrs/0032-flat-wire-item-contract.md`](../.archive_adrs/0032-flat-wire-item-contract.md)) caused frequent validation rejections when models explicitly emitted `null` for unset optional fields such as `"text_ref": null` or `"mode": null` ([`docs/.archive_adrs/0036-optional-wire-fields-declared-nullable.md`](../.archive_adrs/0036-optional-wire-fields-declared-nullable.md)).

## Decision

We will standardize on two primary tool schemas — `read` and `edit` — plus `undo_last_edit`, featuring hoisted file targets, object roots, flat wire items, and nullable optional edit fields (with required fields non-nullable).

1. **The `read` Tool Contract**:
   ```json
   {
     "file": "path/to/file.ts",
     "windows": [
       { "offset": 10, "limit": 20 }
     ],
     "mode": "served"
   }
   ```
   Windows can also be specified as anchor-centered slices: `[{ "around_anchor": "aB3d", "radius": 5 }]`.
   - `file`: The target file path hoisted to the payload root.
   - `windows`: Optional array of window objects. Each window specifies either `{ offset, limit? }` (1-indexed lines; `limit` defaults to 100) or `{ around_anchor, radius? }` (`around_anchor` is a 4-character served anchor; optional `radius` defaults to 10). Accepted up to `MAX_READ_WINDOWS = 16` in `served` and `verbatim` modes, enforced at admission rather than by a schema `maxItems`.
   - `mode`: Defaults to `"served"`, which assigns 4-character hashes, outputs `HASH│content` rows, and records session leases. `"outline"` serves only symbol declaration lines as leased point anchors for orientation and ignores caller windows. `"verbatim"` performs raw reference reads without anchoring, bypassing the 200,000-line admission ceiling.

2. **The `edit` Tool Contract**:
   ```json
   {
     "file": "<string>",
     "edits": [
       {
         "anchor_from": "<string>",
         "anchor_to": "<string>",
         "at": "in-place | before | after",
         "text": "<string | null>",
         "text_ref": {
           "anchor_from": "<string>",
           "anchor_to": "<string>",
           "file": "<string | null>",
           "mode": "copy | cut"
         } | null
       }
     ],
     "mode": "general | literal | null",
     "dry_run": "boolean | null"
   }
   ```
   - Arity: Length 1 is a single edit; length > 1 is an atomic batch (maximum `EDITS_MAX_ITEMS = 32`), applied in memory with cumulative preceding-delta shifts.
   - Content: Exactly one of `text` (literal payload) XOR `text_ref` (span reference).
   - Foreign-source copy: `text_ref.file` names another served file for the span reference; `mode: "copy"` re-inserts the referenced span and leaves the source untouched, while `mode: "cut"` additionally retires the span in the serving file.
   - Placement: Required `at` on every item: `"in-place"` rewrites the resolved span, `"before"`/`"after"` insert at its boundary and require a single-line resolved target; omitted or `null` is refused.
   - Nullability: Optional edit fields (`text`, `text_ref`, `text_ref.file`, root `mode`, `dry_run`) accept `null` as absent to accommodate model emission patterns; required fields (`file`, `edits`, `anchor_from`, `anchor_to`, `at`, `text_ref.mode`) do not.
   - Dry run: `dry_run: true` validates the request and returns the would-be diff without writing to disk, recording undo, updating leases, or serving new anchors; it defaults to `false`.
   - Producer metadata (`range`): Each item may carry `{ from, to }` (1-based inclusive lines in the read snapshot the item's anchors belong to) or `null`. It is not model input: `prepareArguments` deletes any supplied value and sets the resolved range (`null` on an unresolved item or dry run), `normReq` drops it before the engine shape, and `stripEditRanges` strips it from direct engine callers.
   - Durability: A foreign-source `cut` commits as one correlated multi-file transaction ([`docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md`](../.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md)). No filesystem atomicity is claimed across the two renames (`writeAtomic` is per-path). Ordered commit makes the target insert durable before the destructive source retirement, so a crash between the renames leaves recoverable duplication rather than lost bytes; a durable `cut_intent` row and transaction-tagged `file_undo` rows land before the first rename; and `repairCutIntents` runs on the next live apply to complete the cut or restore both from stored pre/post bytes.

3. **The `undo_last_edit` Tool Contract**:
   ```json
   { "path": "path/to/file.ts" }
   ```
   - `path`: The target file path (required non-empty string).
   - Behavior: Reverts this session's last `edit` to the named file, restoring the pre-edit content with the effective EOL recorded by the edit (normalized undo: a pre-edit line-ending mixture is not restored) and its original anchors. A later edit replaces the undo entry; a successful undo deletes it.
   - Conflict: Refuses with `[E_UNDO_STALE]` without writing when the file is missing or its current bytes do not match the recorded result.
   - Correlated cut undo: A file whose undo row carries a transaction id reverts every member of that correlated multi-file cut as a durable transaction — all members validated before any write, a revert intent written before the first rename, a partial failure completed over the remaining members, and the transaction's undo rows cleared exactly once after the last write. A stale or deleted member refuses the whole undo with `[E_UNDO_STALE]`; a defeated completion refuses with `[E_UNDO_REVERT_FAILED]`. Correlated reverts and next-run repair are byte-exact, writing raw pre-image bytes rather than a re-serialization.

### Considered Options

- **Positional tuple arrays (`[from, to, text]`, [`docs/.archive_adrs/0006-compact-json-edit-payload.md`](../.archive_adrs/0006-compact-json-edit-payload.md))** — rejected: OpenAI and Gemini transports refuse array-root parameter schemas; drops top-level file parameter required by permission systems.
- **Separate `replace` and `batch_edit` tools** — rejected: causes agent decision friction; arity is naturally expressed by the `edits` array length in a single tool.
- **Tuple window arrays `[[start, end]]` ([`docs/.archive_adrs/0040-read-payload-single-shape.md`](../.archive_adrs/0040-read-payload-single-shape.md))** — rejected: replaced by object windows `{ offset, limit }` and `{ around_anchor, radius }` in [`docs/.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md`](../.archive_adrs/0041-read-payload-flat-file-target-with-windows-and-top-level-mode.md) to support anchor-centered inspection.
- **Strict non-nullable optional fields ([`docs/.archive_adrs/0032-flat-wire-item-contract.md`](../.archive_adrs/0032-flat-wire-item-contract.md))** — rejected: frontier LLMs frequently emit explicit `null` values for unset options such as `text_ref`; declaring them nullable prevents spurious schema validation errors.

## Consequences

- The object-root shape validates against OpenAI, Anthropic, Gemini, and DeepSeek strict-schema transports ([`docs/.archive_adrs/0006-compact-json-edit-payload.md`](../.archive_adrs/0006-compact-json-edit-payload.md), [`docs/.archive_adrs/0032-flat-wire-item-contract.md`](../.archive_adrs/0032-flat-wire-item-contract.md)).
- Hoisted `file` parameter ensures full compatibility with pi event hooks and security policies.
- Single-file edits and batches apply in memory under a single write lock with one per-path atomic write, eliminating intermediate disk states; a foreign-source cut spans two per-path renames and claims no filesystem atomicity, relying on ordered commit, durable intent, and repair instead.
- Clean separation between editing workflows (`mode: "served"`), passive reference inspection (`mode: "verbatim"`), and declaration-only orientation (`mode: "outline"`).
