# ADR-0021. Undo Is Session-Scoped and Content-Versioned

Date: 2026-12-01

## Status

Accepted

Relates to [0001. Content-Addressed Line Identity (CAS/MVCC)](0001-content-addressed-line-identity-cas-mvcc.md), [0004. Model-Tool Boundary and Error Protocol](0004-model-tool-boundary-and-error-protocol.md), [0019. EOL Normalization, Normalized Undo, and the Built-in EOL Config](0019-eol-rewrite-normalized-undo-and-the-eol-config.md), and [0020. Session-Scoped Store Attachment and Detachment](0020-session-scoped-store-attachment-and-detachment.md). Downstream report: `Rianico/dsh-better-edit#155`.

## Context

`file_undo` holds one row per path (`path TEXT PRIMARY KEY`) and the last edit to overwrite it wins, whichever session wrote it. `undo_last_edit` therefore reads a path-global register: two sessions that served the same bytes share one undo slot, A's undo reverts B's edit, and the successful undo deletes the entry B would have used. The tool result names the file and nothing else, so the model cannot tell whose edit it reverted.

The model's belief is first-person. It never saw the other session's edit, so when it calls `undo_last_edit` it is asserting "the file still holds the bytes my last edit left; restore the ones before". A path-global row silently substitutes a different expectation for that assertion. The store's other session-keyed tables (`served_leases`, `served_session_meta`) already scope served state this way, and sessions already share one store handle within a process ([ADR-0020](0020-session-scoped-store-attachment-and-detachment.md)); undo was the remaining path-scoped register.

## Decision

The undo entry is the top — and only — element of **this session's** undo stack for a path, and exact bytes decide whether it may be popped. We will:

1. **Key the entry by `(session_id, path)`.** One row per session per path, depth 1: an edit replaces it, a successful undo deletes it. The session key selects the row; `undo_last_edit` never reads another session's entry.
2. **Gate the pop on exact bytes.** The precondition is that the current bytes equal the entry's recorded result re-encoded at its effective EOL. Pass → restore the pre-image, re-serve the restored rows under the calling session, delete the entry. Fail → `[E_UNDO_STALE]`, nothing written, entry kept. No entry → refuse.
3. **Clear only the caller's entry on `write`.** The write hook stops being path-global for undo, so a peer's `write` can no longer destroy this session's history.
4. **Never retry after a conflict, and never cross sessions.** A conflict is terminal for that entry: the caller re-reads and issues a new edit. Replaying the stored pre-image after observing the peer's change is still unsafe, because the entry is a snapshot to restore, not an inverse edit to re-apply.
5. **Version by content, not by write event.** The store records every write (`snapshot_id` is `AUTOINCREMENT`), so a byte-identical peer write is a new store version. Undo ignores that on purpose: the model's read-set is content, and aborting on a difference it cannot observe would be a false conflict that no re-read resolves. A byte-identical peer write is not a conflict.
6. **Treat undo as a content CAS, not a rebasable transaction.** `edit` stores an intent over lines (lease → `line_id`) and can transparently rebase it ([ADR-0001](0001-content-addressed-line-identity-cas-mvcc.md)); undo stores a whole-file snapshot, so there is no coordinate to relocate and abort-on-conflict is the only safe resolution.
7. **Make a fork own nothing until it edits.** A fork gets a new session key and inherits neither the parent's leases nor its entry; its rows persist for the parent's key. Seeding is refused because `/fork` truncates the branch at an earlier user message, so parent edits after that point are not in the fork's context. Clone-only seeding is a possible later record.
8. **Leave legacy rows unowned.** A pre-migration row has no `session_id`; it is never adopted and reads as no history for every session. The next edit writes a fresh row. The composite primary key forces a table rebuild, not an `ALTER`.
9. **Expire entries with the janitor.** Undo rows are deleted after `SERVED_TTL_MS`, the same seven-day TTL as served leases, so one row per session per path stays bounded.

### Considered Options

- **Path-global row plus an owner column, with a warning or an opt-in guard.** Rejected: it makes the row attributable but keeps the wrong abstraction. After a peer's edit the caller still cannot undo its own still-present change, and the tool must decide whether to warn or refuse a foreign entry. Session keying needs no policy: an entry is either yours or absent.
- **Per-session history of unbounded depth (a true stack).** Rejected for this record: a pre-image is whole-file text, `file_undo` is not TTL-pruned today, and depth adds truncation rules for `write`, cut transactions, and conflicts. Depth 1 satisfies "revert my most recent edit"; depth N is a separate product decision.
- **Rebasing the undo like an edit, via leases.** Rejected: the entry stores a snapshot, not a delta, so there is nothing to relocate. Applying a stale whole-file revert on top of an intervening change is exactly the bug this record closes.
- **Using the store's write version (`snapshot_id`) as the conflict witness.** Rejected: it aborts on byte-identical writes the model cannot observe, turning a safe undo into an unresolvable refusal.
- **Seeding a fork's entry from the parent.** Rejected for now: `/fork` cuts the branch at an earlier message, so the fork never saw the parent's later edits; copying them would grant undo rights over edits outside its context. `/clone` copies the whole active branch and could seed, but that is a conversation-lineage decision, not an undo one.

## Consequences

Easier: the tool's data now matches the model's assertion, so an undo can never revert another session's edit; a peer's `write` or `edit` cannot erase this session's entry; and the refusal states a fact about the file rather than a guess about its author.

Harder: `file_undo` needs a composite key and a table rebuild; `saveUndo`, `getUndo`, `clearUndo`, and the transaction lookup must thread the session key (the mutation pipeline already carries it); the `write` hook must key its clear; the janitor gains one predicate. The tool help changes from "the last edit on the file" to "your last edit to the file" — model-facing, and therefore a MINOR surface change.

Residual risk: the byte gate is optimistic. Sessions inside one process are serialized by pi's per-path mutation queue, but an out-of-process writer can land between the check and `writeAtomic` — the same window the mutation pipeline already documents. Load-bearing assumptions: `ctx.sessionManager.getSessionId()` is present for every tool call (the undo success path already requires it), `resume` keeps the session key and `fork` does not ([ADR-0020](0020-session-scoped-store-attachment-and-detachment.md)), and content is the version the model reasons about. If any of those changes, this record needs revisiting.
