# Changelog

## [Unreleased]

### Bug Fixes

* **read:** disclose the inherited 2000-line / 50KB read-page truncation caps and the `windows: [{ offset, limit }]` paging path in the `read` tool description, matching pi's built-in read disclosure; runtime limits are unchanged. (#474)

* **deps:** bump the `ws` and `js-yaml` overrides (dev-time toolchain transitive dependencies) to clear the current high-severity `pnpm audit` advisories; no runtime dependency change. (#474)

* **read:** restore fail-closed malformed-window handling in the read-expansion providers — a shared finite-number `isOffsetWindow` guard declines anchor-shaped, keyless, and NaN/Infinity windows with `provider_declined` in all four providers instead of fabricating spans, and the provider-contract arch guard now catches outline types imported from `ast-provider` and re-exported from consumer modules. (#472)

### Performance Improvements

* **hashline:** fuse the ASCII check into the pure-JS xxh32 lane reads so ASCII lines skip the separate prescan, with anchors and hashes unchanged and non-ASCII lines falling back to wasm. (#471)

* **served-session:** replace the Map and doubly-pass allocation in `dedupServedAnchors` with a bounded typed open-addressing table keyed by the packed anchor word, falling back to the exact Map implementation for small, non-Latin1, non-4-char, or over-capacity inputs. (#485)

* **snapshot-lineage:** decode loaded-view anchors and line IDs with explicit loops and drop the redundant anchor-list revalidation in `getSnapshotView`, with packed-lineage validation and corrupt-row refusal unchanged. (#486)

* **hashline:** check `view.lineCount` instead of materializing a throwaway `view.anchors()` array in `lookupSnapshotHit`, so a snapshot hit decodes the anchor list exactly once (and a count mismatch materializes none), with hit/miss and fail-closed semantics unchanged. (#487)

* **hashline:** copy snapshot-hit line IDs into the required result array with a direct loop instead of an iterator conversion, with digests, view threading, and aligned-path behaviour unchanged. (#488)
* **pairing:** probe the forced boundary before building frequency maps (duplicate-canon sets only on a boundary match, full maps lazily when the engine reuses them), skip the entry sort when pairing insertion is already monotonic, skip the homogeneous carry when every previous line is paired, and mark paired anchors during the alignment pair loop on the contiguous all-paired path — pairings, anchors, retired hashes, and line identities byte-identical. (#489)

* **hashline:** pre-size the sparse used-anchor index in `LineTable.ensureUsedBits` from the anchors plus blocked-seed count, allocating the final power-of-two table once (capped at 262,144 slots) instead of rehash-growing from 16 slots, with promotion, reserved-index handling, and anchor allocation unchanged. (#490)
* **read:** reuse the read path's already-decoded normalized text in the selection-note paragraph provider instead of re-reading plain-text files whole, with the direct file-read fallback and all refusal semantics unchanged. (#491)

* **served-session:** add a `LIMIT 1` mismatch pre-probe to lease retirement in range so an unchanged snapshot materializes no active lease identities and runs no retirement writes, with probe/prepare failure falling through to the full scan and all deferral semantics unchanged. (#492)

* **snapshot-lineage:** emit the single contiguous run directly when `contiguousRunsOf` positions are already strictly ascending and contiguous, skipping the Set allocation and sort on the stat-adoption and served-lineage paths, with the exact dedupe-and-sort fallback (and its runs) unchanged for unsorted, duplicate, reverse, and empty inputs. (#493)

### Code Refactoring

* **read:** unwrap the dead multi-file scaffolding in the single-file read pipeline (`OrderedOutcome`/`routedContent` and the 1-element result loops) into a linear admit→plan→load→render→record flow, move the outline fold helpers (`outlineFoldRanges`, `outlineFoldMarkerWindows`) into the read-plan seam, and import `fmtReadPreview` directly from `file-content/preview` in the bash/write lifecycle hooks and tests; observable behaviour (truncation, warnings, outline folds, recording, retired-shape history rendering) is unchanged. (#472)

* **bash:** break the bash-classifier/decide import cycle by moving the pure AST segment parser, slice algebra, and single BashClass union (closed DeclineReason) into a bash-conversion leaf that decide imports, unify the text-target loader and bash serve epilogue across view/multiview/search, share the numbered-line formatter, and fold the banner module into lifecycle-hooks; observable behaviour and frozen banner/refusal strings are unchanged. (#472)

## [2.26.0] - 2026-12-28

### Features

* **read:** restore lean 2-bullet `prompts/read-guidelines.md` (covering `verbatim` reads, `outline`-first on code files >200 lines, and explicit `limit`), raise `DEFAULT_WINDOW_LIMIT` from `50` to `100` (synced in `README.md` and ADR-0003), sharpen `around_anchor`/`radius` diagnostics and schema descriptions, and serve Markdown ATX headings (`.md`, `.markdown`) as `section` outline symbols with linear heading parsing and bounded reads/sanitization (closes #459; follow-ups in #461). (#462)

### Bug Fixes

* **read:** count CR and CRLF terminators toward the markdown outline visible-line budget, so CR-only files past 200,000 visible lines are refused like LF files, a CRLF split across a read chunk boundary counts once, and a trailing unterminated line counts. (#467)

### Performance Improvements

* **store:** cache guarded SQLite handle and statement wrappers with shared lazy `OwnOverrideBinding` slots, skip busy-budget allocations on the contention-free `withBusyRetry` happy path, share `build-dist` `EXTERNALS` with `bench-large-edit`, and harden the `build-dist` entry guard against aliased/unresolvable invocations. (#457)

* **hashline:** add a pure-JS ASCII xxh32 fast path bit-exact with xxhash-wasm, fuse canon/raw line digests into one pass, and bind checked snapshot lineage zero-copy after encode-time anchor validation. (#458)

* **edit:** promote byte-backed `LoadedSnapshotView` with content-bound validation and single-pass line-ID decoding, thread precomputed `snapshotHash` across read and edit seams, splice cached `canonHashes`/`rawHashes` in `LineTable.splice()`, skip redundant lineage BLOB copies on lease-free edit cache hits, replace the 1.85 MB `UsedBits` clone with sparse index-preserving used-anchor accounting, and keep empty-file snapshot line count aligned with `walkLines`/`splitLines`. (#460)

* **read:** add O(window) stat-hit warm-read scanning with fail-closed `line_count` validation, a 1 MiB capture budget with fallback decode, and slices-only observer seams (preserving full content for full-interest observers and accounting bridge drops via `dropCount`); collapse `pairLineage` to a single sort/assert pass reusing `forcedBoundaryRun` frequency maps; and pass `oldLines`/`newLines` directly into `genDiff` to eliminate double full-content splits and prefix/suffix joins. (#463)

* **store:** bump `HASH_STORE_VERSION` with a transactional, idempotent migration replacing dense JSON `served_session_meta.hashes` writes with compact snapshot-anchored `mirror_mode` representations, guarded 60s TTL refresh (`DENSE_MIRROR_REFRESH_MS`), post-write `mirrorOnly` commits, transactional write-before-lease ordering with `INVALIDATED_MIRROR_VIEW` re-grant repair, and word-membership undo anchor helpers without full restored `Set<string>` allocations. (#464)

* **store:** bump `HASH_STORE_VERSION` to v18 with a transactional, idempotent migration storing `line_lineage` as content-addressed CoW 1024-line (16 KB) chunks keyed by dual-seed `xxh32` hash with compact per-snapshot manifests (~17 KB instead of ~1.6 MB on a 100k-line single-line edit), overlapping-chunk windowed reads, a generation-keyed validated-chunk cache with rollback-safe ABA high-water tracking and post-`ROLLBACK` invalidation, accurate chunk byte pricing and safe reclaim in `vacuumSnapshots`, and fail-closed corrupt/missing chunk healing. (#465)

* **read:** sanitize each outline chain level's name once per level object (WeakMap memo at the row-header seam) instead of rescanning it per descendant row, so a skipped-heavy ancestor title no longer costs O(rows × titleLen); sanitized output is byte-identical. (#468)

## [2.25.0] - 2026-12-25

### Features

* **license:** change the project licence from MIT to MITNC-1.1 (MIT + No Capture, `LicenseRef-MITNC-1.1`): source-available terms that keep commercial use free for everyone except the Excluded Parties defined in Section 2(a), with RimuruW, Yugimob, and Rianico credited as copyright holders in `LICENSE`. (#449)

### Bug Fixes

* **edit:** bound the model-facing diff text for `edit`, `undo_last_edit` and batch results to 400 lines and 80 KiB with an exact truncation hint, while `details.diff`, served rows and persisted bytes stay raw. (#444)

* **edit:** preserve recorded-history rendering for historical edit calls omitting `at`, so transcript entries from before `at` became required keep showing the file path and edit count. (#437)

* **contracts:** harden `edit`, `read`, and `undo_last_edit` schemas and admission: mark `edit[].range` internal, trim the `edit.mode` enum prose, bound `undo_last_edit.path`, reject whitespace-only `text_ref.file` and malformed normalized `span.file`, and fail `read` `mode: null` with `E_BAD_PAYLOAD`. (#438)

### Performance Improvements


* **store:** defer snapshot materialization's whole-file line split until after the adopt-existing return, forward already-built lines from read and hash-identity callers into the descriptor, walk raw content once for canon/raw digests, and fail closed with `E_INTERNAL_INVARIANT` on fresh-insert alignment mismatches so lineage and row state stay consistent. (#445)
* **store:** replace per-row snapshot lineage with one packed 16-byte-per-line BLOB per snapshot carrying uint32 line identity, canon digest, raw digest and the anchor spelling, plus a transactional idempotent legacy migration. Snapshot rows, line IDs, leases, undo pins, vacuum pricing and persisted JSON stay unchanged. (#441)
* **edit:** share one repaired line table across a turn, copy untouched anchors and line IDs locally while splicing replacements, scope per-file served/canon/blocked/lease state to the turn, and lazily plan drift from served positions with bounded diff work. Anchor byte identity, duplicate-line identity, committed-snapshot adoption, preview/no-persist, drift notices and error contracts stay unchanged. (#441)
* **store:** validate and bind packed lineage before stat adoption, validate once per adoption transaction, decode served line ranges in a single pass, avoid full active-id materialization and refresh an unchanged active lease set in place. Invalid or missing lineage heals through content-hash materialization. (#441)
* **bench:** replace wall-time gates with deterministic retired-instruction and hardware-cycle counters from `proc_pid_rusage`, add baseline-relative fail-closed comparison and document the measurement procedure in `docs/reference/performance-measurement.md`. Wall time, CPU time and load average are diagnostic context only. (#441)

* **store:** add a trigger-maintained committed-snapshot byte counter and an O(1) under-budget vacuum fast path: inserted snapshots check the global total plus retention only for their own paths, defer `listPinned` until eviction is possible, and keep full-sweep semantics, pins, soft overflow and actual-byte pricing intact. (#446)

* **store:** refresh an active lease set only when its timestamp is older than a one-minute horizon, so a re-serve inside the window skips the full-path lease UPDATE while the seven-day TTL boundary and lease grants stay unchanged. (#447)
* **read:** resolve a stat-matched snapshot before decoding and decode read pages with a count-only pass, so stat-adopted reads skip the whole-file line split while cold reads and materialization still receive the lines in one pass. (#447)
* **hashline:** align checksum-miss content against the latest lineage without re-copying prior rows, using direct row indexing when lineage lines are contiguous and fused pairing and canon loops; anchors and line identities stay unchanged. (#447)

## [2.24.0] - 2026-12-19

### Features

* **edit:** require an explicit `at` placement on every edit item — `"in-place"` rewrites the span, `"before"`/`"after"` insert at its boundary — refusing omitted or `null` `at` at schema and admission; the prompt description, README, GLOSSARY and ADR-0003 stop teaching a default. (#429)
* **edit:** add applied model warnings `[W_INSERT_PLACEMENT_HINT]` (in-place replacement repeats the anchor line) and `[W_TEXT_REF_HINT]` (literal text repeats another served file's span), naming the exact `at` placement or `text_ref` payload to use without refusing the edit. (#429)
* **prompts:** restore a compact edit guideline for `dry_run`: preview complex or high-value edits without writing, skip it on standard edits because it costs a turn, and note dry-run diffs grant no new anchors; low-thinking ablation baseline median 81.5 -> 84 with 6/6 probes and no extra turns. (#436)

* **read:** replace the page, section, and selection-range header text with one compact grammar (`L1-5 of 40`, `L52 of 40`, `(La-b)`), mark outline pages in the page header, drive outline rows from each symbol with `export`, `type` and `re-export` labels, spans, fold-gap markers and no silenced one-line or repeated-chain rows, and exclude anonymous object-type members. Old transcripts keep rendering unchanged; chrome messages, anchors, leases and the fold gate are untouched. (#425)

### Performance Improvements

* **edit:** reuse the mutate loop's working-buffer anchors in finalize instead of recomputing the stable-anchor map for the applied result, removing one full-file hash pass per edit. When an edit's own removed hashes would shift a colliding fresh allocation, the loop derives that finalize-authoritative map once so anchors, committed-snapshot adoption, removed/blocked handling and duplicate-line identity stay byte-identical. (#411)
* **store:** read compact `(line_number, line_id)` lineage rows for working-buffer identity setup and lease position lookup, and build the by-line identity array directly instead of inverting an intermediate map; pairing reads only the four columns it uses. Duplicate-line identity, preview/no-persist pairing fallback, drift rebases and lease resolution stay unchanged. (#411)
* **edit:** carry the checksum-miss alignment's inherited line identities through edit-load snapshot upserts and served-read enrollment into snapshot materialization, so drifted content is paired once instead of twice. Pairing results, homogeneous-run ordinal carry, duplicate-line identities, lineage rows, leases, drift notices, preview/no-persist and stat-adoption fallback stay unchanged. (#411)
* **served:** cache each JSON-parsed, validated served mirror against the exact stored `hashes` string, so repeated phases of one read/edit turn reuse it while every hashes-column write clears the bounded map and a changed row, including another connection's, still reparses. Internal readers share a frozen view and module boundaries return fresh copies; corrupt-row drop, null gaps, duplicate anchors, truncation and canon digests stay unchanged. (#411)
* **bench:** add a reproducible dev-only large-file benchmark that drives the registered read and edit tools in fresh sandboxed processes, verifies post-edit bytes and reports median/range, CPU/wall limiter, failures and host load across clean, drift, 3k, 100k, batch and cold/warm read scenarios; record the before/after attribution, dense-mirror parse measurement and remaining lineage-persistence, hashing and drift-alignment bottlenecks in `docs/analysis/large-file-edit-benchmark.md`. (#411)
* **prompts:** prune the always-loaded tool prompts from 9,076 B to 1,268 B (-86%) by removing the duplicate root schema description in `src/read.ts` and the redundant read and undo guideline prose, keeping the two edit guidelines that state the anchor rule and the diff-chaining rule. A 26-run ablation across DeepSeek V4.1 Flash and Muse Ember 1.1 at low thinking showed no regression (0 parallel violations and 0 errors on DeepSeek with median 92 versus 88.5 baseline; 0 errors and 4/4 probes on Muse). Tool payloads and recorded history are unchanged. (#413)

## [2.23.0] - 2026-12-17

### Performance Improvements

* **hashline:** count occupied bits at the `setBit` seam so a full hash space answers `E_LARGE_FILE` in constant time — an entry check replaces the 14,776,336-step exhaustion sweep — while allocation order and every anchor stay byte-identical. The count rides with the per-call bitset and is seeded once with the reserved all-digit band, so the counter and the bits can never disagree. (#393)
* **hashline:** materialize anchors directly from a char-code table and drop the per-identity spelling memo, halving the hash-space-exhaustion stress test with byte-identical anchor output. One `String.fromCharCode` over four `Uint8Array` lookups replaces prepend string building, and `hashAt` computes directly instead of paying a Map hit the compute now beats; the `HASH_CACHE_MAX_ENTRIES` bound and its memo are retired. (#385)
* **store:** write a snapshot's lineage in 500-row multi-row `INSERT` chunks instead of one prepared statement per line, cutting the lineage write of a 30k-line edit from 65-91 ms to 40-60 ms. Line order, the caller's transaction and the returned snapshot id are unchanged. (#394)
* **store:** grant leases only for the served diff rows a committed edit already knows, then re-stamp the remaining active leases' snapshot hash in one UPDATE inside the same transaction, so the uniform fast path still selects served coordinates. The served mirror stays dense and retirement is unchanged; the edit/undo lifecycle hook records the mirror only because materialization already granted the leases. (#400)

### Features

* **pi-lens:** report each edit item's resolved served line range as `edits[].range` so the read guard can re-check an anchor edit on a >3,000-line file: a serve-time anchor→line map feeds `prepareArguments`, reversed anchors heal to min/max, `before`/`after` sends the boundary line, a same-file `cut` covers the retired source span, and a miss, mixed snapshot or dry run sends `null`. Ranges come only from content-bearing serves. The field is stripped before admission and never reaches the engine. (#404)

## [2.22.3] - 2026-12-09

### Bug Fixes

* **read:** state `[E_LARGE_FILE]`'s line budget as the anchor admission bound it is — "exceeding the 200,000-line limit for hash-anchored rows" — instead of an "edit limit", so a read refusal no longer names an edit remedy; one fact serves the served-read, edit and allocator arms, and no arm inherits another's `write`. The error contract's three dead `docs/adr/` links now point at `docs/.archive_adrs/`. (#376)

## [2.22.2] - 2026-12-07

### Bug Fixes

* **pi-lens:** send coverage-only caller evidence for text-less serves, so a diff or reject-and-serve mirror reports the ranges it showed without asking pi-lens to sample the disk and mint a whole-file content binding that a later formatter or branch switch invalidates and a following read cannot clear. (#375)

## [2.22.1] - 2026-12-05

### Bug Fixes

* **prompts:** state the rule the downstream report reproduced: keep anchor hashes and `HASH│` prefixes out of `text`, do not repeat replaced lines you are not keeping, and insert next to a line with `at` instead. The optional-null list and the refusal shape line now name `dry_run`, three always-loaded schema descriptions lose a redundant negation or a doubled clause and `text_ref.file` gains its default, and dry-run diffs are stated to grant no new anchors. (#372)

## [2.22.0] - 2026-12-02

### Features

* **lifecycle:** claim the SQLite store handle per session and close it when the last session detaches. Closing truncates the WAL, a teardown never creates `hash-store.sqlite`, and persisted leases, snapshots, lineage rows and undo records stay. A host that disposes a raw session calls the exported `releaseHashStore` to release the handle. (#362)
* **undo:** scope the model-facing undo wording to the caller's session and state the conflict rule once: another session's edit or `write`, a formatter or any out-of-band write that changes the file refuses undo with `[E_UNDO_STALE]`, writes nothing and keeps the entry, while a byte-identical rewrite is not a conflict. No payload change. (#370)

## [2.21.2] - 2026-11-26

### Bug Fixes

* **read:** separate the intrinsic per-line cap from the remaining response budget in multi-window reads: a window whose first recoverable row misses the budget is omitted with a remaining-budget notice and leaves the budget for later windows, a partly fitting window stops in its own header, and an oversized notice always names the full per-line limit instead of the shrunken remainder. (#361)

## [2.21.1] - 2026-11-25

### Bug Fixes

* **edit:** render every batch rejection through one grammar: a `[MODEL] Batch rejected: K of N edits failed; nothing was written.` verdict line, then one bullet per failing item carrying that item's own code with rows and `Options:` indented beneath it. The atomicity trailer is deleted and overlaps fold in as the later item's `[E_BATCH_ABORT]` failure. (#349)
* **edit:** record the rows a batch-overlap refusal serves as leases, so a retry can reuse a shown anchor with no re-read; the guideline no longer tells the model to re-read after an overlap refusal. (#349)
* **edit:** route foreign-reference failures through the batch verdict: a multi-item call with an unresolvable `text_ref` now renders `[MODEL] Batch rejected: K of N edits failed; nothing was written.` with one bullet per failing item instead of the first bare error; a 1-item call keeps the bare error. (#349)
* **edit:** merge gate-validation failures into the single post-load verdict: the span gate returns validation failures instead of throwing, and the merge site unions materialization, parse, and gate failures in call order with `total` as the call's item count and a recorder built from the loaded file; overlap still throws through the seam, and a file-load error now surfaces before admission failures. (#349)
* **canon:** fence stored canon evidence by the full `CANON_VERSION:ANCHOR_GENERATION` snapshot epoch. A snapshot, lease or stat stamp from an earlier canon no longer pairs `line_id`s against today's digests, resolves an anchor, or adopts on stat identity, so a pre-v4 lease cannot carry its line identity across an external intra-line whitespace rewrite. Anchors read under a prior canon need a fresh read; same-epoch leases, pairing and stat adoption stand. `undo_last_edit` re-derives a prior-epoch pin on restore, so its lease names the current epoch and serves the next edit without an intermediate read. No migration or schema change. (#340)

### Code Refactoring

* **edit:** assemble every batch rejection through one seam that builds the error, records the rows it shows, then throws; every row-carrying rejection now mirrors rows through the one recorder, including the noop-loop rejection (previously leased without observer notify). (#349)

### Performance Improvements

* **edit:** trim refusal rendering to one shape line: drop the echoed request bytes, the inlined canonical-payload paragraph, the duplicate batch-noop warning, the repeated suspicious-text count, and a redundant sentence and doubled periods. (#349)

### Documentation

* **edit:** align the served description and guidelines with the emitted shapes: both `Current range` headings are named with their lease rule, `[USER]` lines are stated as informational `content`, and the retry instruction is an `[E_*]` token with the line it opens. (#349)

### Tests

* **edit:** ratchet the warning-header producers: a new arch test holds that no string literal under `src/` outside `src/domain-errors.ts` contains a rendered `[MODEL]/[USER] [W_...]` header or a bare `[W_CODE]` token, with an empty size-pinned allowlist; the three sanctioned render sites (`formatWarning`, `formatReadWarning`, `DomainError`) are pinned. (#349)

### Miscellaneous Chores

* **changelog:** re-attribute the diagnostic-rendering entries to the PR that landed them, so the ledger's provenance resolves against a commit reachable from `HEAD`. (#350)

* **edit:** delete the two unreachable `E_STALE_ANCHOR` fallback headlines in the foreign-reference rejection path: the only throwing callee's five codes are all consumed by the passthrough sets, so the fallbacks are dead. Non-DomainError failures now rethrow unchanged, and a test pins the exact code and message for each reachable foreign rejection. No rendered message changes. (#349)

## [2.21.0] - 2026-11-25

### Features

* **edit:** admit optional `dry_run` in the edit payload contract and execute as a validated, non-persisting preview. A dry-run execution runs standard validation, generates the hypothetical diff with blank line gutters and suppressed anchors, returns `[DRY RUN]` in the response header and `details.dryRun: true`, and skips all file writes, undo recording, and session lease mutations. (#346)

### Bug Fixes

* **edit:** pair duplicate lines in the applied diff by anchor identity instead of Myers text position, so a removed row names the line actually removed and survivors keep their own anchor. The response pipeline now takes one caller-supplied `renderedDiff` projection — the dead single-file builder and the second render are gone. (#331)
* **store:** align a checksum miss against the latest committed lineage with pin-bounded pairing, so an externally deleted duplicate twin retires its own anchor and the surviving twin keeps its exact prior anchor instead of inheriting the deleted twin's. Unpaired anchors return through `HashOptions.retiredHashes` for the session tombstone; ambiguous intervals fail closed. (#347)
* **store:** carry anchors ordinally across one contiguous homogeneous raw-byte run on a checksum miss, so an external shrink keeps the surviving prefix's anchors and retires the overflow, while a run crossing an indentation or whitespace change fails closed. Lineage now persists a per-line raw digest (`raw_hash`) to prove the run holds one spelling. (#347)
* **store:** give anchors and line ids one pairing owner, so a homogeneous run's shrink or growth edit resolves on the surviving ordinal without an intervening read and only the overflow copy retires. A drifted full read now tombstones the anchors its alignment retired, a drifted edit tombstones its own, and a clean success omits `details.driftNotice` instead of emitting an empty string. (#347)

## [2.20.0] - 2026-11-24

### Features

* **eol:** add the built-in `eol` config (`AUTO`, `LF`, `CRLF`, `CR`; default `AUTO`) and its `PI_BETTER_EDIT_EOL` override, resolved env > project > global > default through the shared settings ladder. One effective EOL with its source now drives every write decision; `.editorconfig` is not read in v1. (#318)
* **eol:** disclose normalization on both surfaces. A mixed file's `read` page appends `[W_MIXED_EOL]` after its rows with the whole-file counts and the effective EOL; an `edit` whose write changes pre-image terminator bytes emits `[W_EOL_REWRITTEN]` naming the target, its source, and the count changed. (#318)
* **edit:** introduce dual-mode span verification and disclosure. In strict mode (`PI_BETTER_EDIT_SPAN_MODE=strict`), unserved interior spans are refused before mutation with `E_UNSERVED_RANGE`. In default hint mode, unserved removals in applied diffs are disclosed with blank line-number gutters and adaptive fold markers, and replaced unserved interior lines emit warning `W_UNSERVED_INTERIOR`. (#309)

### Bug Fixes

* **eol:** normalize the foreign cut's forward writes at each member's effective EOL and disclose `[W_EOL_REWRITTEN]` per cut plan, matching ordinary edits. A cut's `file_undo` rows now record the ending the member wrote, so next-run repair rebuilds the post image from it; rollback, correlated revert, and repair still write the raw pre-image bytes. (#321)
* **undo:** restore ordinary undo at the effective EOL the edit wrote (`file_undo.effective_ending`; pre-existing rows fall back to `ending`), so undoing a mixed file returns normalized content and a healthy file no longer refuses with `[E_UNDO_STALE]`. The response says the pre-edit mixture is not restored; correlated cut reverts and next-run repair stay byte-exact. (#318)
* **read:** state oversized-line limits as facts instead of recommending Bash. An oversized row now reads `[Line 2: 205.1KB; not shown.]` and the trailing notice says `[Line 2 exceeds the 50.0KB limit; the read tool cannot show it.]`, so hosts without Bash and remote filesystem backends receive no unrunnable `sed` command or path placeholder. Row anchors, pagination, and truncation behavior are unchanged. (#300)
* **edit:** give both unserved-interior messages one structural shape. The strict `[E_UNSERVED_RANGE]` refusal and the hint `[W_UNSERVED_INTERIOR]` warning now share one formatter that names the replaced file-line count, how many of those lines were never served, and the exact absolute file lines as compressed runs capped at five entries. A single unserved line prints `Unserved file line: 3` instead of a `3-3` range, and non-contiguous holes list their real runs instead of a min..max envelope that named served lines. (#322)

### Code Refactoring

* **store:** fold the served mirror into `served_session_meta` and drop the `served` table. The mirror, blocked-hash set, epoch id and outline folds now share one row per `(session, file_path)`, and each upsert names only its own column. An expired mirror clears `hashes` to NULL instead of deleting the row, so drift dedup and outline folds survive the TTL sweep. Serialized mirror bytes, holes, trailing-null trimming, corrupt-state drops and lease authority are unchanged; a legacy `served` table is left in place and ignored, so a warm cache costs one re-read. (#316)

## [2.19.3] - 2026-11-22

### Bug Fixes

* **read:** restore image attachments in codemode on hosts with structured tool results: `tools.read()` returns the image data, MIME type, and accompanying note instead of just the note. Text-only results and model-facing content are unchanged. (#298)
* **canon:** narrow `canon(line)` to trim-only, so an external writer that changes whitespace inside a string literal no longer pairs with the served line: one leading and one trailing run of the frozen 28-code-point class is stripped, interior bytes stay significant, and `CANON_VERSION` moves 3 → 4 so pre-v4 snapshot rows are inert cache misses with no migration. Re-indentation and a trailing-whitespace strip still rebase cleanly; an intra-literal rewrite now retires the lease and rejects `[E_TARGET_LOST]` with the bytes untouched. (#296)

## [2.19.2] - 2026-11-20

### Bug Fixes

* **read:** render a `verbatim` page that mixes ordinary lines with an over-budget line instead of throwing `preview row 0 has no selected line`. The oversized path no longer asks for an anchor `verbatim` never prints, so the ordinary rows that fit are shown with the warning naming the oversized line. (#294)

## [2.19.1] - 2026-11-18

### Bug Fixes

* **read:** emit the `read` parameters as one root `type: "object"` instead of a root-level `anyOf`, so Gemini 4 on Vertex (`functionCallingConfig.mode: "VALIDATED"`) stops rejecting every request with `400 INVALID_ARGUMENT`. `mode` is now one optional `served | verbatim | outline` enum; the outline-exempt 16-window cap is enforced by admission as before, so an over-cap served call now fails with `Read request accepts at most 16 windows.` instead of a schema-validation message. (#282)

## [2.19.0] - 2026-11-16

### Build System

* **comment-gate:** hold tests and tooling to the comment grammar instead of `src/` alone. `harness/no-comments` now runs over `test/**` and `scripts/**`, the generator's scan scope matches the rule (418 files), the 4,213 violations those surfaces held are drained, and a `#!` line is recognised as an interpreter directive rather than a comment. `Ref:` is the only citation tag, and a tool directive (`eslint-disable*`, `oxlint-disable*`, `pi-lens-ignore`) may state its reason as free-form prose after `--`. (#280)

### Documentation

* **read:** teach the outline workflow in the served prompts: start with outline above about 200 lines, read a span under 150 lines in one call, use a 60-line window for a larger function, and do not read the whole file to verify. (#275)

## [2.18.2] - 2026-11-15

### Bug Fixes

* **read:** accept a `windows` list a model serializes as a JSON string. `normalizeReadPayload` folds a JSON array onto the array the schema requires before validation, so a stringified window serves its rows instead of failing validation and falling back to a whole-file read; a parse failure or a non-array value still fails with the existing `windows must be an array` refusal. (#273)

* **read:** name the `windows` array contract in the refusal. A non-array `windows` is refused in `prepareArguments` before the schema union runs, so the model reads `"windows" must be an array of windows: [{ offset, limit }] or [{ around_anchor, radius }]. A JSON string is not an array.` instead of the outline variant's missing `mode`; the direct admission path speaks the same sentence. Accepted window shapes are unchanged. (#274)

## [2.18.1] - 2026-11-15

### Bug Fixes

* **edit:** walk the outline fold gate in served coordinates, so a body an anchored read has served stays editable after an earlier batch item changes the line count, and keep a rejection raised inside that changed batch buffer from recording its uncommitted-buffer rows as served. Such a rejection now shows no rows, says they grant no leases and names the current-file lines an anchored read would serve. Unread folded interiors are still refused. (#270)

* **edit:** name a refusal raised inside a changed batch buffer in current-file coordinates only. Its headline, first offending line and bounded-read sentence no longer leak working-buffer numbers, an `E_UNVERIFIED_RANGE` arm keeps its served coordinates instead of double-mapping them, and a noop-loop rejection raised after an earlier item changed the buffer is served-or-absent too — no rows shown or recorded, no lease, prior served record kept. (#270)

## [2.18.0] - 2026-11-07

### Features

* **read:** add outline mode serving symbol declaration lines as single-line leased windows. Fold ranges record to the store and spanning edits refuse fail-closed; point edits still apply. ADR-0016. (#267)

## [2.17.0] - 2026-11-04

### Features

* **edit:** disclose invisible code-point substitutions in the edit response. A frozen classifier (`src/file-content/invisible.ts` — the 21 canon-stripped, 16 canon-surviving and control code-point sets with a Unicode name table) compares the replaced span's on-disk lines against the written lines and annotates each substituted code point with a caret sub-row naming its class, its Unicode name and its 1-indexed code-point column. Content rows stay byte-faithful, the edit always applies, and no warning code is added. (#234)

* **read:** serve exactly the window a read asks for, and name the enclosing span on the page header instead of widening the serve to that span. The note states the span's kind, name and extent, and is keyed by span so several windows inside one block share one note. A pre-lookup gate keeps unreadable paths and whole-file reads away from the parser. The provider layer, the grammar host and its fixtures are kept; the trigger, the four caps, the superset rule and five control surfaces are deleted. (#247)

* **read:** anchor the selection-range note on the window's first line and render the enclosing chain as a breadcrumb of at most three levels, outermost first, keeping the innermost on trim. A straddling window now names the method it starts in instead of degrading to the class, with the innermost extent as the clause range. The read payload shape and served lines are unchanged. (#252)

### Bug Fixes

* **hashline:** derive the anchor from the line's raw bytes, so an anchor is a function of its own line. `canon` keeps alignment and verification — `pairSnapshots`, the page gate, drift, the write-hook served-row scan — and no longer derives one. Two lines whose canons fold together (`const s = "a`+NBSP+`b";` and `const s = "a b";`) are now two identities, and a canon-unchanged edit serves the content-derived anchor instead of a probe spelling. `ANCHOR_GENERATION` moves 1 → 2; `CANON_VERSION` does not. (ADR-0013) (#254)

* **read:** bind the selection-range note's extent to its own name as `(span a-b)`, choose the preposition from the window's last line (`in` inside, `starts in` on an escape), and join the breadcrumb with ASCII ` > `. The comma bound the extent to the whole compound chain, the shared word `lines` collided with the window's own extent, and `in` asserted a containment the window escaped in 23 of 45 recorded notes. Binding costs no characters; `starts in` costs 7 on a straddle only. (#260)

* **replay:** fail a note carried by a whole-file page. Such a page normalises to the range it covers, and nothing larger can enclose the file, so a note there is a violation by construction — which the gate's own doc already said while the predicate waved it through. `notesInPage` passes the page total to `isLegalNote` beside the window it records, and `isLegalNote` rejects any window that is its whole file. The hole was unreachable: the renderer never notes a whole-file page. (#260)

### Tests

* **replay:** retarget the corpus replay at the selection-range note, retiring `pnpm run replay:read-expansion` with the widening it measured. The gate counts the notes served headers carried by provider source, fails an illegal note, and reports the same-file re-read share against a pre-change corpus with a 95% noise band. An absent or session-less corpus exits 2 rather than passing vacuously. On the operator host the corpus predates the note, so its effect on re-reads is unmeasured, not zero. (#247)

* **replay:** read the shipped `; <in|starts in> <label> (span a-b)` clause in the gate, keeping the legacy `; in <label>, lines a-b` shape so a corpus recorded before the parenthesized extent still counts. A note is illegal when its window covers its whole file, when its span misses its window's first line or equals the window, or when it contradicts its own preposition; the gate doc, the CLI help and the README state that rule exactly. (#260)

### Documentation

* **docs:** record ADR-0013 — anchors derive from raw bytes and the canon is an alignment digest — and correct the README's formatter claim: what survives a format pass is the lease, not the anchor spelling. The measured outcome table is unchanged. `GLOSSARY.md` restates the `anchor`, `canon`, `canon digest` and `canon_stripped codepoint` entries, and ADR-0002 and ADR-0010 carry the amendment. (#254)

* **docs:** replace the read-expansion replay record with [selection-note-replay.md](docs/agents/selection-note-replay.md) — the single `pnpm run replay` command, the note evidence by source, the correctness rule, the noise rule and the measurement — record the same measurement in ADR-0012's Consequences, and drop the widening claims from the README's read section and slash-command list. (#247)

* **docs:** record the final read-expansion verdict: across five task suites and roughly 1,500 trials no trigger or cap setting improved the score outside noise, twenty widenings in one bracketed leg made no difference, and the feature never reduced repeated reads. A transcript walk over 76 widenings shows why — the agent returned to that file in 18, re-read the just-served range in 10 of 21 follow-ups, and used an added line once. The shipped settings stay harmless and cheap. (#221)

* **docs:** record the read-expansion benchmark evidence: a three-leg paired run on Pi 1.4.0 showing the 2.14.0 to 2.16.0 bump is cost-neutral and score-neutral once retry volume is normalised, with sandbox provenance, activation proof and the threats to validity. (#221)

* **docs:** measure the selection-range note. Four `micro-swe` legs on Pi 1.4.0 show it fires on 51.4% and 56.2% of windowed reads, that the named span covers over half the file in 42% and 39% of firings, and that no follow-up read ever covered the named span — 0 of 20. The cause is the straddle: a window crossing two methods has no method containing it, so the note degrades to the enclosing class. The score comparison is invalid — the same arm scored 16/16 then 10/16 as provider latency drifted about 2x. (#251)

* **docs:** record [ADR-0014](docs/adr/0014-anchor-the-selection-range-note-on-a-point-not-a-range.md), which amends ADR-0012's anchor. The note now names the chain of blocks enclosing the window's first line, at most three levels joined by ` › `, rather than the smallest block containing the whole window. The glossary's `enclosing span` and `selection-range note` entries and the README's note section all stated the superseded rule, and move with it. The record defers naming both ends of a straddle. (#253)

* **docs:** fold the refined note's measurement into [selection-range-note-measurement.md](docs/analysis/selection-range-note-measurement.md) and ADR-0014. Two legs of the same suite show the coarse share — the named span covering over half its file — falling from 15 of 37 (41%) to 3 of 50 (6%). A bare class name survives once in 32 notes, where it was 8 in 19. The score endpoint stays dead: the on arm spans 7 to 15, the off arm 12 to 16, and the within-arm spread exceeds the between-arm difference. (#255)

* **docs:** record [ADR-0015](docs/adr/0015-reject-naming-both-ends-of-a-straddle.md), which closes the item ADR-0014 deferred by rejecting a second span on a straddle. A straddle is 23 of 45 noted reads. Every candidate form was measured on one real window: ` + ` costs 38 characters, ` to ` costs 39, `, ends in ` costs 45, and per-level extents cost 49. The record corrects ADR-0014's estimate for that last option, which was 14. Naming endpoints hides the interior of a window crossing three blocks, and a second span needs a second parse of the source. (#261)

### Code Refactoring

* **read:** retire the served-rows invisible-codepoint notice. Served rows carry no disclosure; the classifier stays as the edit path's data layer. The notice was retired on four measurements: every in-scope code point already tokenizes distinctly, the benchmark cannot observe a notice's effect, the shipped notice asserted a hazard the code did not implement, and the load-bearing mechanism is the model's own edit. (#234)

* **read:** rename the provider-failure log to `selection-range.log`, the artifact's name having outlived the widening it was built for. The first write adopts an operator's existing `read-expansion.log` and its rotated generation, each only while its new path is absent, so a bug report written before the rename stays readable. What the log records is unchanged: the file, the source and the refusal reason of a failed span lookup. (#249)

### Build System

* **gate:** run the pull-request-free ledger shape floor in `pnpm run verify`, so an invented `### Section` or an over-budget entry fails locally instead of on the first push. Section integrity moves into the gate's `ticket` phase, which needs no pull-request number; `ledger` still reports the same finding once, and the eleven conventional-commit section names are unchanged. (#250)

## [2.16.0] - 2026-11-01

### Features

* **store-janitor:** report the janitor's maintenance pass to the operator: one info line for removed rows and reclaimed space, an info note when a busy store defers the compaction, and a warning — files untouched, plus the diagnostics log path — when compaction fails or the store is damaged and rebuilt. The notice prints on `session_start`, is log-only on `session_shutdown`, and every janitor console write now routes through that one per-event surface. (#197) (#198) (#199) (#200)
* **read:** widen a small read to the block that encloses it — function, method, class, heading section, paragraph or shell function — through one boundary seam. Windows fold before the 24-line trigger, and each block is capped at 80 lines of code or Markdown and 40 of plain text. A widened read names what it served in `[widened <requested> -> <served>, <label>]`; oversized code and plain-text blocks refuse silently, while an oversized Markdown section clamps and reports its extent. (#202) (#207) (#208) (#212) (#215)
* **read:** keep leading decoration with its item: TypeScript JSDoc and decorators, Python decorators, Go doc comments and stacked Rust attributes. Methods widen to the method rather than its class, impl or trait, and nested blocks widen to the enclosing function. (#209) (#210) (#211) (#215)
* **read:** add document units: a Markdown probe serves its heading section and treats `#` inside fences as content, a plain-text probe serves its paragraph, and line-oriented data extensions never expand. (#203) (#215)
* **read:** fetch grammars lazily. No grammar ships in the package; the first supported-language expansion fetches one into the state root, verifies its committed SHA-256 and caches it. Offline, digest-mismatch and unloadable paths serve the exact window with no model-visible error. (#204) (#215)
* **read:** add `read.expansion`, resolved through the same ladder as `bash.view`, and an optional qualified-name seam that consults only an already-attached language server and never starts one. Applied and refused expansions append to `read-expansion.log`, whose first entry of a session carries the resolved rung. (#213) (#206) (#215)
* **read:** make the wasm host optional: `web-tree-sitter` is an optional dependency loaded by dynamic import, so the extension still loads when the package is absent. Grammar-backed reads then serve the exact window with no note and no fetch; Markdown, plain text and bash expansion keep working, and `read-expansion.log` records one `runtime_absent` refusal per session. (#216)
* **read:** name each expansion refusal: `no_provider`, `boundary_crossing`, `over_cap` with its block size, `grammar_unavailable`, `cold_grammar`, `runtime_absent`, and one `toggle_off` per session, alongside the existing trigger and bounds reasons. `session_start` pre-warms grammars for the workspace's top-level extensions; a read that cannot finish a fetch inside its 250 ms budget serves the exact window as `cold_grammar`, and the shared fetch lets the next read widen. (#218)
* **read:** close the widened-note vocabulary to one `SpanKind` union: the 26 lowercase LSP 3.17 `SymbolKind` names plus the five documented extensions `arrow`, `impl`, `trait`, `section`, and `paragraph`. Every language ships a grammar-node-type data table beside its provider, and an unmatched node now declines instead of printing its raw type. Rust impl and trait headers widen as `impl`/`trait`, never LSP `Object`, and the optional resolver still replaces only the name. (#219)
* **read:** restore type aliases as the sixth extension, `typeAlias`: TypeScript `type_alias_declaration`, Go type declarations and Rust `type_item` widen again with that label. `PRODUCED_KINDS` now pins the exact kinds any current provider can emit, alongside the protocol-membership pin; `enumMember` and `typeParameter` render as `enum member` and `type parameter`, while the audit keeps their union spelling. (#220)
* **tooling:** add `pnpm run replay:read-expansion`, which reports per-language same-file re-read share and served-line waste from two session corpora, accepting a language at 200 or more reads with a 20% relative fall. (#205) (#215)
* **prompts:** replace the retired claims about symbol and heading widening with this tool's own terms: the trigger, the caps, the Markdown clamp extent and the widened-note chrome. An architecture test pins them. (#215)

## [2.15.0] - 2026-10-31

### Features

* **config:** relocate user-level settings and all persistent state out of `~/.config/pi-better-edit`: global settings move to `${PI_CODING_AGENT_DIR:-~/.pi/agent}/extensions/pi-better-edit/settings.json`, the project file to `<cwd>/.pi/agents/pi-better-edit/settings.json`, and the store, the pre-SQLite `hash-store.json` and `diagnostics.log`/`.1` to `${XDG_STATE_HOME:-~/.local/state}/pi-better-edit/`. `XDG_CONFIG_HOME` leaves resolution, a relative `XDG_STATE_HOME` counts as unset, and an unusable state root fails store-dependent calls closed with `[E_ACCESS]` instead of forking a fallback. (ADR-0050) (#190) (#191)
* **config:** adopt user settings from the retired locations once, in the order new file → `<PI_BETTER_EDIT_CONFIG_DIR>/pi-better-edit.json` (only when that variable is set) → `$XDG_CONFIG_HOME/pi-better-edit/pi-better-edit.json` → `~/.config/pi-better-edit/pi-better-edit.json` → `~/.pi/agents/pi-better-edit.json` (project: new file → the flat `.pi/agents/pi-better-edit.json`): the bytes are written through the atomic writer, verified by parse, and only then is every retired source renamed `.bak`. A failed adoption still serves the keys it read, project adoption is skipped — without a warning — when the tree is unwritable, and `.bak` files are never warned about or deleted. `XDG_CONFIG_HOME` is read only to find those retired sources. (ADR-0050) (#190) (#191)
* **config:** start the store fresh under the new state root: the old `hash-store.sqlite` is left untouched and its path logged once per session, because an un-restarted older session may own it, while `hash-store.json` and the diagnostics logs move in and `.corrupt-*` dumps are deleted. Retired roots are searched in one order — the override, `$XDG_CONFIG_HOME/pi-better-edit`, `~/.config/pi-better-edit` — and a failed move withholds the `.migration-v1` marker so the next session retries. `PI_BETTER_EDIT_CONFIG_DIR` keeps its verbatim meaning, remains the only thing that can move the store, and now owns `<override>/settings.json` and `<override>/state/`. (ADR-0050) (#190) (#191)

### Bug Fixes

* **config:** carry an override or `XDG_CONFIG_HOME` user's settings and state across the relocation instead of abandoning them: the retired-source lists become one ordered set (override root, XDG config root, `~/.config`), so `<override>/pi-better-edit.json` is adopted into `<override>/settings.json` and `<override>/hash-store.json` plus the logs move into `<override>/state/`. A `rename` across filesystems now copies and unlinks instead of losing the move, the migration marker is written only when no move failed, and project adoption skips an unwritable tree before attempting the write. (ADR-0050) (#190) (#191)

### Documentation

* **adr:** compact architecture decision records into a canonical 7-record suite (ADR-0001 through ADR-0007), archive historical records ADR-0001–0050 to `docs/.archive_adrs/`, and align glossary, agents, and readme documentation with active architecture. (#196)
* **adr:** land ADR-0050 recording the split of settings (pi agent dir) from state (XDG state dir), the verbatim override that now owns `<override>/state` and is still the only mover of the store, the fresh-store policy with the abandoned-store log, the artifact move/delete table, the settings adoption precedence with `.bak` retirement, the `[E_ACCESS]` fail-fast and the MINOR classification; point ADR-0037's store-directory paragraph at it rather than rewriting the record, and update the README, the schema prose and the MVCC spec's path mention. Docs only; the behaviour ships in the `config` entry above. (#190) (#191)

## [2.14.0] - 2026-10-28

### Features

* **bash:** admit an inert `wc -l`/`-c` count tail after the last verified block of a multi-block, statically glued compound (ADR-0048 D4): the verified blocks keep their banners, anchors and per-block leases, and the count's already-observed bytes ride through raw and unleased. Only `wc` with `-l`/`-c` and file operands qualifies; a tail before any block or before a later block, stdin, a redirect, a pipeline, another command, a glued single-block chain, and any post-block `cd` still decline with their original reasons, and D10's single-leading-block behaviour is unchanged. (#185) (#186)
* **bash:** serve context searches (ADR-0048 D3): admit `grep -A/-B/-C`, long context flags, and `rg -C` on single-file searches; match and context rows around `--` are re-read, byte-compared, and leased under the existing key. `SEARCH_MAX_TOTAL_ROWS` bounds total rows independently; recursive/multi-file context, attached short spellings, mixed options, and `-c`/`-o`/`-l` stay refused. (#183) (#188)
* **bash:** serve multi-file views (ADR-0049): admit `cat`, `cat -n`, `nl -ba`, and numeric `sed -n` over two or more newline-terminated files as per-file page sections; line-count boundaries, per-file leases, zero-row pages only inside a served result, and whole-command raw on any failed proof. Configurable `bash.multiFile.maxFiles` / `maxRows` (defaults 10 / 2,000) via `/pi-better-edit bash-view multi-file`. (#183) (#188)
* **bash:** serve terminal display tails (ADR-0048 D2): `cat -A`, `cat -vet`, `od -c`, `xxd`, and `hexdump -C` over raw-slice views are proved by re-running the transform on a temporary copy of the exact re-read slice, then serving the raw anchored rows with a disclosure. Transform bytes are never served or leased; unsupported heads, missing transforms, lone-CR files, and over-cap output pass through raw. (#176) (#189)


### Documentation

* **adr:** land the bash serve admission record as ADR-0048 with an explicit accepted/deferred split (D1 accepted and implemented by #175, PR #177; D2 tracked by #176; D3/D4/D5 tracked by #183) together with its corpus analysis, and retarget the #175 serve-seam comments to cite ADR-0048. Comments and docs only; no behavior change. (#178)
* **adr:** record ADR-0048 D4 as accepted and implemented by #185 instead of deferred, extending the D1 amendment note and splitting the tracking bullet so #183 covers D3/D5 only. Docs only; the behaviour itself ships in the #185 feature entry above. (#185)
* **adr:** propose ADR-0049 for multi-file bash views: per-file page sections, line-count boundaries, zero-row pages, cross-file `sed` ranges, configurable 10/2,000 caps, and a real-workload evidence gate; implementation remains deferred. (#183)
* **adr:** record ADR-0048 D3 as accepted and implemented by #183 instead of deferred, adding the amendment note, the tracking split, and an "As implemented" paragraph that pins the admitted spellings, the leased-context geometry, the independent total-row cap and the compound boundary. Docs only; the behaviour itself ships in the #183 feature entry above. (#183)
* **adr:** accept ADR-0049 and record the M7 evidence gate as met, with the captured real-workload shapes, the limitation that only plain `cat` over 2+ files is attested, the twelve-fixture matrix, the implementation notes (numbering conventions, zero-row page literal, stream-leading BOM, no compound envelope, caps as policy); mark ADR-0048 D5 as landed through ADR-0049. Docs only; the behaviour ships in the #183 feature entry above. (#183)

## [2.13.4] - 2026-10-24

### Bug Fixes

* **bash:** refuse ambiguous `FILE:LINE:content` splits and non-monotone search rows at the serve seam, so every served row is byte-verified and its interval is ordered; add a real-binary attribution property suite. (#175) (#177)
* **prompts:** state what the tools actually do: bash-view and auto-read rows count as served, `[W_*]` is informational and `[E_*]` retries, `cut` removes the source span, undo names its scope and `E_UNDO_STALE` invariant, and a `-` diff row is not served. Read's description drops 2494 → 1377 chars; the guidelines become plain procedural English with glossary terms. The `mode: "literal"` escape stays refusal-only per ADR-0021, now pinned by a test. (#179) (#180)
* **errors:** replace the never-rendered per-code `remedy` with a refusal-scoped `Options:` list on the three codes whose evidence admits two neutral moves (`E_SUSPICIOUS_TEXT`, `E_BATCH_ABORT`, `E_UNDO_UNAVAILABLE`); every other rejection states facts only. `E_SUSPICIOUS_TEXT` branches `text`/`content`, discloses `mode: "literal"` once, and counts one submission as `1 time`. Fact-only producer messages, foreign-reference headlines and batch trailers lose their embedded imperatives; a wrapped item's options are indented under its bullet. (ADR-0047) (#181)

## [2.13.3] - 2026-10-22

### Features

* **store:** adopt an unchanged file from its `stat(2)` identity instead of re-deriving every line: stamp `ino:size:mtimeMs:ctimeMs` on the materialized snapshot and resolve only the kept page's lineage, verifying each served line against its committed canon hash. Any mismatch falls back to the content-hash path; touch, atomic rename, and same-size/same-mtime rewrites are covered. (store version 11, ADR-0043) (#166)
* **hashline:** pair a one-region change without scanning the unchanged boundary: zip the prefix/suffix whose canon is globally unique on both sides, then run patience pairing only on the changed middle. Duplicated or mismatched boundaries fall back to the full scan; untouched lines keep their anchors. (ADR-0044) (#166)
* **store:** end a served lease's authority at the 7-day TTL (hard expiry, ADR-0045): an un-retired lease older than `SERVED_TTL_MS` no longer resolves, and the janitor deletes expired active leases in bounded off-path batches. Resolution and vacuum share one expiry predicate; a lease exactly at the TTL still resolves, while retirement keeps its own 1-hour grace. Anchors older than the TTL fail closed and need a fresh read. (#166)
* **store:** reclaim the file space lease GC frees: run one gated `VACUUM` after a maintenance sweep (ADR-0046), only when free pages are at least a quarter of the file and at least 1 MB, and only on lifecycle events. A contended rewrite waits briefly and defers with a reason; the outcome reports reclaimed bytes and failures never escape the hook. (#166)

### Bug Fixes

* **store:** keep cache-hit reads off the LRU vacuum's store-wide pin scan by running retention only when a materialization inserts a fresh snapshot; add the covering `(file_path, served_snapshot_hash)` lease index (store version 10) so a fresh commit's sweep stays cheap on a large lease table. (#166)

### Code Refactoring

* **architecture:** reorganize internal module seams with no behavior change: delete the hashline barrel and retarget its importers, move serve rendering into served-session, fold the hash facade into snapshot-store/snapshot-io, move read admission into file-content/admission, sever the ambient IO fallback, and move store open/busy/janitor policy into store-kernel. (#167)
* **read:** make the page header the only chrome: it states the file's total line count, the shown range, and — for a byte-truncated page — the budget it stopped at. Remove the pagination footer and unify auto-read, bash-view, search and file-list banners into the same bracket grammar; `verbatim` is the sole mode marker. (#173)

## [2.13.2] - 2026-10-21

### Features

* **diagnostics:** internal failures are recorded in `<configDir>/diagnostics.log` (JSONL, 1 MiB cap with one rotated generation) instead of being written to the terminal Pi's renderer owns; `/pi-better-edit` reports the log path, size and last write. (#164)
* **config:** the global settings file moves from `~/.pi/agents/pi-better-edit.json` to `<configDir>/pi-better-edit.json`; a file left at the retired location is adopted on first read, written to the new path and renamed `.bak`. (#164)

### Bug Fixes

* **bash-view:** a `&&` chain whose operand is a compound statement (`for`, `if`, `while`, `time`, `{ …; }`, `( … )`, `case`, a function definition, `[[ … ]]`) no longer crashes the conversion; the chain fails closed and the raw output passes through. (#164)

## [2.13.1] - 2026-10-19

### Bug Fixes
* **read:** keep multi-window TUI call titles within their render width, preserve stable cached output across repeated renders, and retain builtin component reuse and invalidation instead of falling back after a `setText` error. Narrow titles truncate the count rather than overflowing. (#158)

## [2.13.0] - 2026-10-18

### Features
* **bash-view:** admit the Tier-3 interception surface (#82): `grep`/`rg` as downstream filter stages (`cat f | grep -v x`) and an unnumbered search source translated into a `keep` filter, multi-file `grep`/`rg PATTERN FILE...` served as per-file `FILE:LINE:content` sections, `grep -r`/`rg` directory walks that never descend into hidden or `node_modules` directories, an anchorless existence-checked `rg --files` list, and the `sort -u`/`uniq`/`wc -l` line-set consumers. Every bound fails closed to raw output with zero leases, and numbered sources and views still compose with nothing downstream. (#82) (#121)
* **bash-view:** admit Tier-2 view spellings to interception: explicit `-e` search patterns (separate, attached, cluster-close; exactly once), multi-range `sed -n -e RANGEp` merged at parse, and numbered `cat -n` / `nl -ba` sharing one full-file renderer. Malformed shapes fail closed to raw bash. (#82) (#120)
* **bash-view:** give `sed`/`cat`/`head`/`tail` views the same bracketed file banner the search and filter pipelines already use — `[<path> (lines X-Y of Z)]` for a slice and `[<path> (N lines)]` for a whole file — in place of the `<read>` tool's `=== Lines X-Y of Z ===` section header, which the read tool keeps. (#134) (#136)
* **bash-view:** admit a numbered `grep`/`rg` search piped into `head`/`tail` as a search with the slice applied to the resolved matches — only surviving rows are leased, rendered and counted under their original file line numbers, and a slice that removes every row declines. (#135) (#138)
* **bash-view:** intercept multi-statement compounds that combine literal banner prints with admitted views or searches — each segment's expected bytes are verified left to right against re-read disk, verified blocks anchor with leases for survivors only, and the peel halts with the verified prefix plus raw remainder at the first mismatch. (#135) (#138)
* **read:** the payload collapses to one canonical shape — the schema accepts only `{ files: [{ file, windows?, mode? }], mode? }`, the admission fold and its `legacyPage` support structure are deleted, and the repo's own call sites are migrated. Legacy-only payloads are rejected with the same error a file-less call gets; recorded transcripts still render via the projection fallback. Single-window reads using the preferred `files` shape now carry the §4.4 continuation footer they previously lacked. (#142) (#145)
* **read:** the payload is one flat target — the schema accepts `{ file, windows?, mode? }`, one file per call with parallel calls for fan-out; the outer `files` array, per-file `mode`, and the multi-file caps are deleted, and the repo's own call sites are migrated. Retired shapes are rejected; recorded transcripts still render via the projection fallback, single-window reads keep their §4.4 page chrome, and multi-window calls show `(N windows)`. (#147) (#148)
* **bash:** admit a compound with a single leading view/search block and an inert `wc` tail — no glue required (relaxation A, ADR-0039 D10): the block renders with its standard banner and anchors, then the tail’s raw bytes. Second blocks, non-first blocks, post-view/post-block `cd`s, and unsafe tails still decline with their original reasons. (#152) (#156)

### Bug Fixes
* **lifecycle:** the bash conversion chain is now data — an ordered `RULES` table with one `decide` walk owns precedence, and a single `renderDecision` routes by `decision.kind`. No behavior change. (#151) (#155)
* **lifecycle:** the four bash banners live behind one `bashBanner(kind)` builder — the frozen text is byte-identical, only the definition site moved. (#150) (#154)
* **read:** the served file header names the shown range a single windowed read actually rendered — `[f (lines a-b of N)]`, matching the bash view — while whole-file and multi-window reads keep the bare total. (#149) (#153)
* **errors:** drop the "Pass a plain file string and retry." tail from the three `fs-write` null-byte invariants: they raise `E_INTERNAL_INVARIANT`, which carries no remedy, so its message states the fact alone. The arch oracle now also reads the messages real producers pass — the code set derived from the registry's remedy-free entries — so a planted tail at any site fails the suite. It had checked only each code's declared format against its own example payload, which is how the tails survived #93. (#125) (#129)
* **store:** quarantine and rebuild the hash store on the first statement that fails with a corruption error, instead of leaving the damage for the next open or janitor run. The guarded handle rethrows the original error, so callers still fail loud. (#100)
* **read:** the TUI call line again shows the target file and line range for the canonical multi-file payload: one projection derives the display path (first target) and range (single file, single offset/limit window) for both renderers, while legacy shapes render exactly as before. (#141) (#144)

### Code Refactoring
* **config:** re-home the three config setters' enum guards off `E_BAD_PAYLOAD` onto the remedy-free `E_INTERNAL_INVARIANT`, since a typed slash command cannot reach them: every handler narrows its tokens and the overlay offers only enum choices. Their messages state the fact and name the offending value with no retry tail, and the command handler no longer renders a DomainError's `[MODEL] [E_…]` envelope into the user channel — the envelope goes to the log while the user sees a plain failure notice. (#94) (#126)

## [2.12.0] - 2026-10-13

### Features
* **store:** render the store's own section in `/pi-better-edit lens status` with configuration ladder provenance (`default` | `global` | `project` | `env`) and resolved path. The settings resolve through `resolveStoreJanitorSettingsWithSources` per key, while `isHealthy` and `shutdownDb` retain their explicit health check and checkpoint boundaries. (#90) (#103)
* **store:** run the store janitor on non-hot-path lifecycle events (`session_start`, `session_shutdown`) with batched deletes and deep quick_check recovery. Foreign generation and expired rows are purged in statements bounded by `store.janitorBatchSize` under the throttled `janitor_at` timestamp. (#90) (#103)
* **store:** resolve janitor settings from `.pi/agents/pi-better-edit.json` via a unified configuration ladder. Extracted `src/json-config.ts` handles atomic reads and writes across both lens bridge and store janitor settings, falling back safely to defaults on warnings. (#90) (#103)
* **bash-view:** admit the five Tier-1 `grep`/`rg` flag shapes (`-w`/`--word-regexp`, `-x`/`--line-regexp`, `-m N`, bundled clusters, and trailing flags) to intercepted search (#82). Flags before `--` are honoured while malformed counts or unsupported options fail closed to raw bash. (#83)
* **read:** recover PNG/JPG image reads by delegating to the builtin read tool (PR #52). A lone image returns the builtin's image block; a multi-file call with an image aggregates the blocks into `content` in request order while text targets keep the served and anchor path. Image bytes never enter served, hash, snapshot, or lease state. (#52) (#114)
* **bash-view:** gate interception behind a default-on `bash.view` option in `.pi/agents/pi-better-edit.json`, resolved per key through `PI_BETTER_EDIT_BASH_VIEW` over project file over global file with rung-source reporting. `/pi-better-edit bash-view [on|off|status] [project|global]` (alias `bash`) writes the switch with a five-option picker or the combined status; effective `off` passes views and searches through raw, and the first interception of each session warns once with the off-ramp. (#115) (#116)
* **pi-lens:** review every setting in one headed overlay: bare `/pi-better-edit` or the `settings` token opens target scope, lens bridge, bash view and store janitor rows with effective-source diagnostics, while headless hosts keep the combined status text. The scope switch steers later saves without persisting; each row saves through its matching saver and refreshes. (#117) (#118)

### Tests
* **harness:** harden the vitest harness against host-load timer lateness (#84) — a new `vitest.config.ts` raises `testTimeout` to 20s and `hookTimeout` to 30s, because the observed failures are a 5526ms test body against the 5000ms default and ~14s module-level `beforeAll(initHasher())` hooks against the 10000ms hook default; this is the lever the measurements support, since `isolate: false` fails 19 tests, `maxWorkers: 4` costs +33s wall without removing the failure mode, and `initHasher()` is already a module-level singleton with nothing to hoist. (#88)
* **harness:** isolate the hash store from the developer's real one using a per-worker temp directory under `PI_BETTER_EDIT_CONFIG_DIR`. Tests no longer touch `$HOME/.config` or race concurrent live sessions, with explicit opt-out support for fixed-path fixtures. (#89) (#92)
* **store:** assert the contention episode's structure instead of an exact attempt count (#87b). Added an optional `now` clock parameter to `BusyBudget` to evaluate deadline exhaustion deterministically without host load interference. (#96)

### Bug Fixes
* **errors:** attribute `E_BAD_PAYLOAD` to the registered tool that raised it (`read`, `edit`, `undo_last_edit`) via a typed `subject` field and `withPayloadSubject` helper (#86). Refusals without a stamped tool fall back to neutral phrasing. (#95)
* **store:** budget hash store lock contention explicitly with 250ms internal wait and 8 retry attempts with jittered exponential backoff (#87). Wall-clock deadlines bound contention episodes to 4300ms without waking contending processes in lockstep. (#96)
* **store:** gate store open on a two-part stamp (`PRAGMA user_version` and metadata table stamp) so healthy opens avoid write locks (#87). The generation sweep and version updates run only when store provenance changes. (#99)
* **store:** defer open stamp write to the open's final step so it certifies all registered lifecycle hooks (#87). Stamp writes are retried under the open retry budget if the store is briefly contended. (#99)
* **store:** check stamp-matching opens with a read-only 100-byte SQLite header smoke check rather than full `PRAGMA quick_check` (#87). Validates file magic, page size, and page count in sub-millisecond time while deferring full checks to periodic maintenance. (#101)

### Code Refactoring
* **read:** name the file-count cap's refusal in one constant (`MAX_READ_FILES_MESSAGE`) (#85) instead of an inline template, and pin the 10/11 boundary on both enforcement points — the registered `files`-array `maxItems` that an over-cap tool call actually hits and the admission guard that backstops a caller skipping the schema; the two wordings diverge by construction, because the runtime validates `parameters` before `execute` and builds its message from `maxItems`. (#88)
* **errors:** re-home tool-facing invariant guards onto a new remedy-free `E_INTERNAL_INVARIANT` code — path, snapshot-generation, unknown-fields, anchor-derivation and engine-only seams stop rendering the model-facing payload remedy; the payload keeps its optional subject and the same boundary helper stamps both codes, so model-wire `E_BAD_PAYLOAD` refusals stay byte-identical. (#93)

### Documentation
* **store:** record the janitor's maintenance model (#90) as [ADR-0037](docs/.archive_adrs/0037-store-janitor-lifecycle-maintenance-model.md), covering the lifecycle triggers (`session_start`, `session_shutdown`), throttle settings, batched deletes, and quarantine recovery architecture. (#103)

## [2.11.0] - 2026-10-10

### Features
* **edit:** declare the optional wire fields (`text`, `text_ref`, `at`, root `mode`, and `text_ref.file`) nullable so the served schema admits the `null` that admission already reads as absent, and reframe both XOR refusals as an explicit binary field choice — the flat wire contract, the required fields, and admission behaviour are unchanged. (ADR-0036) (#81)
* **edit:** return the anchored post-edit diff in the model-visible text — `content[0].text` is now the summary line, a blank line, then the same collapsed #174 single-projection diff, while `details.diff` stays byte-identical for TUI clients, so the summary the `tool_result` hook previously discarded and the diff the model edits against now travel together; a follow-up edit anchors on a row the previous edit modified with no intermediate `read`. (#79)
* **read:** disclose non-printable control characters under the verbatim rows (C0 minus tab/LF/CR, plus DEL and the C1 block) instead of escaping the bytes, so the model is warned about characters it cannot see without tokenizer-hostile escapes. (#79)
* **read:** serve many files and many windows in one call — `files: [{ file, windows: [{ offset, limit } | { around_anchor, radius }], mode }]` replaces the single-file shape (legacy `{ file/path, offset, limit }` and `windows: []` still fold, while the prompts publish only `files`), windows merge by interval and each file is walked once, a call carries at most 16 windows across all files and at most 10 files, every file draws on one shared `SERVED_MAX_LINES` budget, and an anchor resolves against the target file's active session lineage whether or not a sibling served rows — unknown/expired/foreign warns inline and the siblings still render, `mode: "verbatim"` renders a resolved window as plain rows and leases nothing, one failing file (or a failing mirror phase) is an inline section rather than a failed call, and each section carries its own `[path (N lines total)]` / `[path (verbatim, N lines, no anchors)]` header with a copy-pasteable `Use windows: [{ offset, limit }]` footer. (#79)
* **bash-view:** intercept pure `grep`/`rg` searches — a strict eight-flag allowlist (`-n|--line-number`, `-i|--ignore-case`, `-F|--fixed-strings`, `-E|--extended-regexp`) over exactly one file operand, with `-n`/`--line-number` injected before execution and before any `--` separator, serves the matched lines as `HASH│content` rows under the frozen `--- Bash search (hashline anchors) ---` header and leases exactly the matched lines, and witnesses every match against a disk re-read, so a non-zero exit, an unparsable line, a forged or stale disk line, or more than `SEARCH_MAX_MATCHES` matches all fail closed to byte-identical raw output — every other flag, pipeline, redirection, compound, glob, tilde, directory and multi-file shape passes through untouched. (#79)

### Build System
* **deps-dev:** import and pin knip 6.40.0 for dead code and export hygiene, and prune unused semantic-release dependencies. (#79)

## [2.10.1] - 2026-10-09

### Bug Fixes
* **edit:** read a null in the nested `text_ref.file` as absent and name the fields that are genuinely required, so a harness using strict structured output is no longer refused for a call it has no way to spell differently. (#77)

## [2.10.0] - 2026-10-09

### Features
* **pi-lens:** retire the frozen v1 bridges and mirror through the unified v2 File I/O Lifecycle Bridge — a single `io-bridge` adapter records served spans (caller content sliced per single-range span, disk evidence only when the notification carried no bytes) and file mutations (whole-file authorship as `write`) via structural `Symbol.for("pi-lens:io-bridge")` detection with no pi-lens import; mutated-file notifications precede served-span notifications so facet-split records reflect post-mutation state; the integration stays optional (only the entry point wires it, removal recipe in README) with the boundary test pinning the v2 surface. (#66)

### Code Refactoring
* **errors:** revise all `E_*`/`W_*` refusal texts to concise single-fact STE100 sentences with structured bullets for batch failures and overlaps, and teach `mode: "literal"` on the refusal surface — no behavior change. (#61)

### Bug Fixes
* **edit:** fall back to git worktree root when outside git repository. (#59)
