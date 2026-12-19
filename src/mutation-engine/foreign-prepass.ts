/**
 * SAFETY: Foreign pre-pass owner — the read-only second-file load of a `text_ref` that
 * names another served file, memoized per resolved path, plus the foreign refusal
 * wrapping and the `mode: "cut"` record the Persist phase commits. Serves the
 * Foreign pre-pass phase of the mutation pipeline and writes nothing.
 */

import { DomainError, type DomainErrorCode } from "../domain-errors.js";
import { resolveTarget } from "../fs-write.js";
import type { HashStore } from "../hash-store.js";
import { resolveLeasedEdit } from "../hashline/lease-resolve.js";
import type { HEdit } from "../hashline/resolve.js";
import { toCwd } from "../paths.js";
import type { NormalizedEditItem } from "../payload-contract.js";
import type { FileSnapshotContext } from "../served-session/serve-render.js";
import { loadForeignServedView, type ForeignServedView } from "./edit-source.js";
import type { ForeignCutRecord } from "./types.js";

/**
 * Foreign-vs-same-file is a resolved-path question, not a spelling one: `./target.txt` and `target.txt`
 * name one file, so a same-file `cut` takes the intra-file path.
 */
async function sameResolvedPath(a: string, b: string, cwd: string): Promise<boolean> {
  const [resolvedA, resolvedB] = await Promise.all([
    resolveTarget(toCwd(a, cwd)),
    resolveTarget(toCwd(b, cwd)),
  ]);
  return resolvedA === resolvedB;
}

export async function foreignRefFileOf(
  item: NormalizedEditItem,
  input: { cwd: string; file: string },
): Promise<string | undefined> {
  const payload = item.payload;
  if (payload.kind !== "reference" || payload.span.file === undefined) return undefined;
  return (await sameResolvedPath(payload.span.file, input.file, input.cwd))
    ? undefined
    : payload.span.file;
}

/** The three never-served codes pass through UNCHANGED however many rows a producer attaches: §0's
 * length proxy holds only because no producer carries rows there, so a code set is honest. */
const NEVER_SERVED_FOREIGN_CODES: ReadonlySet<DomainErrorCode> = new Set([
  "E_UNKNOWN_ANCHOR",
  "E_FOREIGN_ANCHOR",
  "E_STALE_ANCHOR",
]);

/** These codes hold a lease, so retirement or drift must surface with the code that means it: an
 * `E_STALE_ANCHOR` rewrite would name the wrong cause and serve no rows this call holds. */
const LEASED_FOREIGN_PASSTHROUGH_CODES: ReadonlySet<DomainErrorCode> = new Set([
  "E_UNVERIFIED_RANGE",
  "E_STALE_RANGE",
  "E_TARGET_LOST",
]);

/**
 * A foreign-source rejection never renders unleased rows: the rows a leased-range rejection names belong to the FOREIGN file's
 * mirror, and this call must not lease anything it did not write (`loadForeignServedView` is the read-only authority). Rows are
 * therefore SERVED or ABSENT — the leased codes are re-wrapped HERE with their rows dropped and `refFile` named, except
 * `E_TARGET_LOST`, whose format already names the file and carries no rows, so it passes through. §0's never-served pass-through
 * below stays (its exact-code pins ride it); the length guard in it is SHADOWED by the code-set check and is NOT the enforcement point.
 * A never-served foreign anchor is ticketed to the `W_NEVER_SERVED_SHAPE` soft hint but surfaces as a hard
 * rejection here, and that deviation is structural: `[W_*]` codes are the APPLIED tier — `warnBlock` renders
 * them only on a result that mutated — and a foreign failure aborts before any apply, so the channel that
 * would carry the hint never exists for this call. The fallback's `cause` prefers the inner typed cause,
 * so a retirement or drift shape never reports `"never-served"` dishonestly.
 */
function foreignRejection(error: unknown, refFile: string): DomainError {
  if (error instanceof DomainError) {
    if (
      (error.code === "E_UNKNOWN_ANCHOR" ||
        error.code === "E_FOREIGN_ANCHOR" ||
        error.code === "E_STALE_ANCHOR") &&
      error.servedRows.length === 0
    ) {
      return error;
    }
    if (NEVER_SERVED_FOREIGN_CODES.has(error.code)) return error;
    if (LEASED_FOREIGN_PASSTHROUGH_CODES.has(error.code)) {
      if (error.code === "E_TARGET_LOST") return error;
      return foreignLeasedWrap(error, refFile);
    }
    // Ref: docs/spec/content-addressed-line-identity-mvcc.md
    return unreachableForeignRejection(error);
  }
  // Ref: docs/spec/content-addressed-line-identity-mvcc.md
  return unreachableForeignRejection(error);
}

/**
 * Dead-tail backstop for the foreign path (#342): the only throwing callee above is
 * `resolveLeasedEdit` (via the `materializeForeignItem` try block), whose foreign-path
 * throw set is `E_UNKNOWN_ANCHOR` / `E_FOREIGN_ANCHOR`, `E_UNVERIFIED_RANGE` /
 * `E_TARGET_LOST`, and `E_STALE_RANGE` (`E_UNSERVED_RANGE` takes no `spanMode` here).
 * All five are consumed by the passthrough sets above, so reaching here needs a new
 * throwing callee in the try block or a new code outside both sets. A `DomainError`
 * passes through with its own code and message; anything else is rethrown as-is, or
 * wrapped in a plain `Error` when the thrown value is not one.
 */
function unreachableForeignRejection(error: unknown): never {
  if (error instanceof Error) throw error;
  throw new Error("the foreign-source reference failed to resolve.", { cause: error });
}

/**
 * The lease code survives verbatim: retirement or drift must surface under the code that means it — an
 * `E_STALE_ANCHOR` rewrite would name the wrong cause and offer no rows. Any other code throws: the
 * caller's set admits only the two arms above plus `E_TARGET_LOST`.
 */
function foreignLeasedWrap(error: DomainError, refFile: string): DomainError {
  const headline =
    `the foreign-source reference to ${refFile} no longer resolves against that file's served ` +
    `state (rejection: ${error.code}). No rows of ${refFile} were served by this call.`;
  const cause = error.cause ?? error.details.cause ?? "never-served";
  const firstOffending =
    error.firstOffendingLine !== undefined ? { firstOffendingLine: error.firstOffendingLine } : {};
  if (error.code === "E_UNVERIFIED_RANGE") {
    return new DomainError("E_UNVERIFIED_RANGE", {
      headline,
      servedRows: [],
      servedBlock: "",
      cause,
      ...firstOffending,
    });
  }
  if (error.code === "E_STALE_RANGE") {
    return new DomainError("E_STALE_RANGE", {
      headline,
      servedRows: [],
      servedBlock: "",
      cause,
      ...firstOffending,
    });
  }
  throw error;
}

/**
 * Foreign-source copy (ticket-04 §3.3) and the cut record (ticket-04b): a `text_ref` naming another served file is read from that
 * file's CURRENT content through the READ-ONLY half of the lease seam and collapsed to a `literal` payload BEFORE the mutate loop,
 * so a foreign resolution failure aborts the whole call atomically (nothing has been mutated yet) and every downstream gate runs on
 * the bytes that will be written. The assembly is `loadForeignServedView` (edit-source.ts), memoized by `materializeForeignReferences`.
 *
 * SAFETY: the pre-pass read is read-only by construction, not by convention: `loadForeignServedView` is built on
 * `readNormFile(..., { noPersist: true })`, which gates every snapshotIO.upsert (snapshot, lineage, leases) behind that flag;
 * `leaseSpanSource` exposes only `leaseFor`/`rebasedLineOf`/`anchorHomes`, so resolution never re-stamps a lease and never writes
 * `retired_at`; the loop never calls `recordServeFeedback`/`record`/`retire`/`grant` for the foreign path, which `mode: "copy"`
 * never writes, and `mode: "cut"` (ticket-04b) edits LATER under `runCutTransaction` as a first-class transaction member.
 */
async function materializeForeignItem(
  item: NormalizedEditItem,
  refFile: string,
  view: ForeignServedView,
  cuts: ForeignCutRecord[],
): Promise<NormalizedEditItem> {
  const payload = item.payload;
  if (payload.kind !== "reference") return item;
  if (payload.span.mode !== payload.mode) {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message:
        'The "text_ref" payload is inconsistent: its "mode" disagrees with the mode carried by the span it names. Nothing was written.',
    });
  }
  // Ref: docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md
  const { fileLines } = view;
  const snapshot: FileSnapshotContext = {
    fileLines,
    fileHashes: view.fileHashes,
    filePath: refFile,
  };
  const spanEdit: HEdit = {
    content_lines: [],
    hash_bounds: [{ hash: payload.span.anchor_from }, { hash: payload.span.anchor_to }],
  };
  let resolution;
  try {
    resolution = resolveLeasedEdit({
      edit: spanEdit,
      snapshot,
      served: view.served,
      source: view.source,
    });
  } catch (error) {
    throw foreignRejection(error, refFile);
  }
  const l1 = resolution.resolved.hash_bounds[0].line;
  const l2 = resolution.resolved.hash_bounds[1].line;
  if (payload.mode === "cut") {
    cuts.push({
      refFile,
      absolutePath: view.absolutePath,
      spanFrom: payload.span.anchor_from,
      spanTo: payload.span.anchor_to,
    });
  }
  return {
    ...item,
    payload: { kind: "literal", text: collapseSpanToText(fileLines.slice(l1 - 1, l2)) },
  };
}

/**
 * `parseText` maps `""` → `[]` and N newlines → N blank lines (`src/hashline/parse.ts:76-77`), the inverse
 * of `join("\n")`: joining an all-blank span would lose exactly one line, so the all-blank case reuses the
 * wire's own convention. Mixed spans join exactly.
 */
function collapseSpanToText(span: string[]): string {
  if (span.length > 0 && span.every((line) => line.length === 0)) {
    return "\n".repeat(span.length);
  }
  return span.join("\n");
}

/**
 * One read+load+lease per RESOLVED path per batch: without the memo, a foreign file that changes on disk
 * between two items would materialize two revisions into one call with no diagnostic — correctness, not
 * performance. The map is batch-scoped, because a global cache would go stale. A failed item contributes
 * only to the failure list: a failed item leaves a null hole at its call index, so the
 * merge site can union both stages' failures in call order before refusing.
 */
export async function materializeForeignReferences(
  items: NormalizedEditItem[],
  input: { cwd: string; file: string; store: HashStore; sessionKey: string },
): Promise<{
  items: (NormalizedEditItem | null)[];
  cuts: ForeignCutRecord[];
  failures: { error: Error; index: number }[];
  materializedReferenceIndices: Set<number>;
}> {
  const refFiles = await Promise.all(items.map((item) => foreignRefFileOf(item, input)));
  const cuts: ForeignCutRecord[] = [];
  const materializedReferenceIndices = new Set<number>();
  if (!refFiles.some((refFile) => refFile !== undefined))
    return { items, cuts, failures: [], materializedReferenceIndices };
  const views = new Map<string, Promise<ForeignServedView>>();
  const out: (NormalizedEditItem | null)[] = [];
  const failures: { error: Error; index: number }[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const refFile = refFiles[index];
    if (refFile === undefined) {
      out.push(item);
      continue;
    }
    materializedReferenceIndices.add(index);
    const key = await resolveTarget(toCwd(refFile, input.cwd));
    let view = views.get(key);
    if (view === undefined) {
      view = loadForeignServedView({
        path: refFile,
        cwd: input.cwd,
        store: input.store,
        sessionKey: input.sessionKey,
      });
      views.set(key, view);
    }
    try {
      out.push(await materializeForeignItem(item, refFile, await view, cuts));
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      failures.push({ error, index });
      out.push(null);
      continue;
    }
  }
  return { items: out, cuts, failures, materializedReferenceIndices };
}
