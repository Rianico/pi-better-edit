import { Type } from "typebox";
import { EDITS_MAX_ITEMS } from "./constants.js";
import { DomainError } from "./domain-errors.js";
import { HASH_LEN } from "./hashline/alphabet.js";
import type { EditPlacement } from "./hashline/resolve.js";
import { rejectUnknownFields } from "./utils.js";

const normalizedEdit = Symbol("normalizedEdit");

/**
 * The `text_ref` payload: two inclusive bare anchors bounding a served span, an optional serving
 * `file`, and a REQUIRED `mode` — `"copy"` re-inserts the span bytes, `"cut"` additionally retires
 * them. Both modes apply to this file AND to another served file (ticket-04b): a foreign-source
 * `"cut"` commits the insert and the source retirement as one correlated transaction
 * (docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md).
 */
type SpanRef = {
  anchor_from: string;
  anchor_to: string;
  file?: string;
  mode: "copy" | "cut";
};

/**
 * Resolved edit line range reported to the upstream read guard (issue #377): 1-based inclusive lines
 * in the coordinates of the read snapshot the item's anchors belong to. `null` means no signal.
 */
type EditRange = { from: number; to: number };

/**
 * Wire item (ticket-04): exactly one payload per item — `text` or `text_ref` — over the inclusive
 * anchor pair, with optional `at` placement. There is no `op` field and no verbs: the key set IS
 * the vocabulary; content comes from the copy of another served file, which the wire expresses as
 * `text_ref.file` (docs/.archive_adrs/0007-merged-edit-payload-hoisted-path.md).
 *
 * `range` is producer metadata, not model input: `prepareArguments` deletes any supplied value and
 * sets the resolved range (or null), and `normalizedItemFrom` drops it before the engine shape.
 */
export type EditItem = {
  anchor_from: string;
  anchor_to: string;
  at?: "in-place" | "before" | "after";
  text?: string;
  text_ref?: SpanRef;
  range?: EditRange | null;
};

type EditMode = "general" | "literal";

/**
 * Internal normalized vocabulary owned by the admission boundary (ticket-01, renamed ticket-04).
 * The wire never names these shapes: `normReq` builds them once from the validated payload and
 * everything downstream consumes the union — the engine switches on `payload.kind` exhaustively.
 */
export type Placement = "in-place" | "before" | "after";

/**
 * @public Intentional surface (knip): the tuple type is the wire/engine
 * vocabulary check, so the binding is never imported — its reason to exist
 * is the typecheck failure it produces when the unions drift.
 */
export const _placementVocabularyAgreement: [
  Placement extends EditPlacement ? true : never,
  EditPlacement extends Placement ? true : never,
] = [true, true];

/** The anchor pair an item targets — placement and payload are relative to its resolved span. */
type AnchorSpan = { anchor_from: string; anchor_to: string };

export type DesiredContent =
  | { kind: "literal"; text: string }
  | { kind: "reference"; span: SpanRef; mode: "copy" | "cut" }
  | { kind: "empty" };

export type NormalizedEditItem = { target: AnchorSpan; at: Placement; payload: DesiredContent };

export type NormalizedEditRequest = {
  file: string;
  edits: NormalizedEditItem[];
  mode?: EditMode;
  dry_run?: boolean | null;
};

/** The wire-folded request (the admission analyzer's view): canonical keys, pre-union. */
type PreAdmissionRequest = {
  file: string;
  edits: EditItem[];
  mode?: EditMode;
  dry_run?: boolean | null;
};
type NormalizedPayload = NormalizedEditRequest & {
  readonly [normalizedEdit]: true;
};

type RawPayload = string | number | boolean | null | undefined | Record<string, unknown>;

export type NormReqResult = NormalizedPayload | RawPayload;

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNormalizedEdit(input: unknown): input is Record<string, unknown> {
  return isRec(input) && (input as Record<string | symbol, unknown>)[normalizedEdit] === true;
}

export const anchorFromSchema = Type.String({
  description: `Bare ${HASH_LEN}-char hash anchor of the first range line (inclusive)`,
});

export const anchorToSchema = Type.String({
  description: `Bare ${HASH_LEN}-char hash anchor of the last range line (inclusive)`,
});

export const editFileSchema = Type.String({
  minLength: 1,
  description: "Path to the text file to edit",
});

const editAtSchema = Type.Union(
  [Type.Literal("in-place"), Type.Literal("before"), Type.Literal("after")],
  {
    description:
      'Placement of the payload relative to the resolved target span: "in-place" (default) rewrites the span, "before"/"after" insert at its boundary and require a single-line resolved target',
  },
);

const textRefSchema = Type.Object(
  {
    anchor_from: anchorFromSchema,
    anchor_to: anchorToSchema,
    file: Type.Optional(
      Type.Union([
        Type.String({
          description:
            'Served file to read the span from (defaults to this file). Supports "copy" and "cut".',
        }),
        Type.Null(),
      ]),
    ),
    mode: Type.Union([Type.Literal("copy"), Type.Literal("cut")], {
      description:
        '"copy" re-inserts the referenced span bytes; "cut" additionally retires them, in the serving file, foreign-source included',
    }),
  },
  { additionalProperties: false },
);

export const editModeSchema = Type.Union([Type.Literal("general"), Type.Literal("literal")], {
  description:
    'How to treat bytes reproducing served rows: "general" refuses them, "literal" declares them as intended file content',
});

/**
 * Permissive-but-typed (ticket-04): exactly-one-payload and the finite key sets belong to the
 * admission analyzer, not the schema — which still refuses unknown keys at the pi seam.
 */
export const editItemSchema = Type.Object(
  {
    anchor_from: anchorFromSchema,
    anchor_to: anchorToSchema,
    // Ref: docs/.archive_adrs/0036-optional-wire-fields-declared-nullable.md
    at: Type.Optional(Type.Union([editAtSchema, Type.Null()])),
    text: Type.Optional(
      Type.Union([
        Type.String({ description: 'Bare file content for the range; use "" to delete' }),
        Type.Null(),
      ]),
    ),
    text_ref: Type.Optional(Type.Union([textRefSchema, Type.Null()])),
    // Ref: docs/.archive_adrs/0036-optional-wire-fields-declared-nullable.md
    range: Type.Optional(
      Type.Union([
        Type.Object(
          { from: Type.Integer({ minimum: 1 }), to: Type.Integer({ minimum: 1 }) },
          { additionalProperties: false },
        ),
        Type.Null(),
      ]),
    ),
  },
  {
    additionalProperties: false,
    description:
      'Exactly one payload per item: supply "text" or "text_ref", never both (a null in an optional field reads as absent; every anchor and "text_ref.mode" are required).',
  },
);

export const editToolSchema = Type.Object(
  {
    file: editFileSchema,
    edits: Type.Array(editItemSchema, {
      description: "Ordered list of edit items",
      minItems: 1,
      maxItems: EDITS_MAX_ITEMS,
    }),
    mode: Type.Optional(Type.Union([editModeSchema, Type.Null()])),
    // Ref: docs/.archive_adrs/0036-optional-wire-fields-declared-nullable.md
    dry_run: Type.Optional(
      Type.Union([
        Type.Boolean({
          description:
            "When true, validates and returns the diff without writing to disk, recording undo, or updating leases (default false).",
        }),
        Type.Null(),
      ]),
    ),
  },
  { additionalProperties: false },
);

const ITEM_SHAPE =
  "an item is exactly { anchor_from, anchor_to, text[, at] } or { anchor_from, anchor_to, text_ref[, at] }";

/**
 * Short shape verdict for refusal arms (T2).
 */
const EDIT_SHAPE_LINE =
  "Edit payload: { file, edits: [{ anchor_from, anchor_to, text | text_ref[, at] }], mode?, dry_run? }";
export const EDIT_DESCRIPTION = `Edit a range of lines in a text file via \`edit\`: \`{ "file": file, "edits": [{ "anchor_from": a, "anchor_to": b, "text": text }, ...] }\`. Use rows this session served for the file: \`read\`, \`write\`, a diff, or a bash view. \`anchor_from\`/\`anchor_to\` are bare ${HASH_LEN}-char HASH anchors in this file's served rows (lease (session, file, anchor)). One payload per item: \`text\` or \`text_ref\` \`{anchor_from, anchor_to, mode (required), file?}\`, the bytes of a served span (\`mode\` \`"copy"\` keeps it, \`"cut"\` removes it). \`at\`: "in-place" (default), "before", "after". A null optional field reads as absent. An \`[E_*]\` token and the line it opens are your retry instruction. \`[W_*]\`/\`[USER]\` in \`content\` are informational, not refusals.`;
export const EDIT_SNIPPET = `Edit a file range via \`edit\`: \`{"file":file,"edits":[{"anchor_from":a,"anchor_to":b,"text":text}]}\` — anchors are bare ${HASH_LEN}-char hashes copied from served \`HASH│content\` from rows this file served this session. One payload per item: \`text\` is bare content (\`""\` deletes) or \`text_ref\` writes a served span (\`"copy"\` keeps source, \`"cut"\` removes it from this file or \`file\`). \`at\`: "in-place" (default), "before", "after". Chain from diff anchors.`;
export const EDIT_GUIDELINES: string[] = [
  `edit: an \`anchor\` is the bare ${HASH_LEN}-char hash (for example "wUpX"). A \`HASH│content\` line (for example \`wUpX│    pass\`) is a served row, and \`│\` separates the two. Copy only the ${HASH_LEN} chars before \`│\` into \`anchor_from\`/\`anchor_to\`.`,
  "edit: give each item two anchors and one payload field (`text` or `text_ref`). A null in an optional field (`text`, `text_ref`, `at`, `text_ref.file`, top-level `mode`, `dry_run`) reads as absent. Required fields (`file`, `edits`, any anchor, `text_ref.mode`) refuse null.",
  "edit: `anchor_from`/`anchor_to` bound an inclusive range. In-place replaces both boundary lines. Out-of-band writes (bash, scripts, formatters) bypass serve recording. When a served line changes, the refusal serves the current rows. Copy fresh anchors from it. A refusal raised after an earlier item of the call already changed the buffer serves no rows and names the current-file lines instead.",
  'edit: `text` is plain file content. Join lines with `\\n`. Use `""` to delete the range. Keep anchor hashes and `HASH│` prefixes out of `text`, and do not repeat replaced lines you are not keeping. To insert next to a line, use `at: "before"` or `"after"` with only the new lines. The tool refuses a line that copies a served hash echo. `text` is verbatim, so include the indentation you want.',
  'edit: place the payload with `at`. `"in-place"` (default) rewrites the range. `"before"`/`"after"` insert at its boundary and need a single-line resolved target. `text: ""` with before/after writes nothing (noop).',
  'edit: `text_ref` `{anchor_from, anchor_to, mode, file?}` writes a served span into the target (`mode` is required). `"copy"` keeps the source. `"cut"` removes it from this file or `file` in the same call. Prefer `text_ref` to reproduce served bytes verbatim or move them. Use `text` for content you author.',
  "edit: an anchor is bound to the file that served it. The lease is (session, file, anchor). Copy `anchor_from`/`anchor_to` only from the served rows of the file the payload names. That is this file by default, or `text_ref.file` when it names another file.",
  "edit: after success the diff serves fresh `HASH│content` rows: context rows and `+` rows. Copy new anchors from the diff for your next call. Verify that the diff matches your intended mutation.",
  "edit: a `[W_*]` line or a `[USER]` line in `content` is informational, not a refusal. An `[E_*]` token and the line it opens is your retry instruction or a rejection: in a batch, the verdict line names the audience and `K of N`, and each `- edit[i] (path) [E_*]:` bullet opens that item's instruction. Rows under `Current range (fresh read):` or `Current range:` are recorded as served when shown; a rejection that shows no rows grants none.",
  "edit: batch independent ranges in one `edits` array. Inside it, every edit validates BEFORE the first rename, and any failure there writes nothing. A foreign `cut` writes its files in a fixed order. A rollback restores the captured bytes, and one that fails is repaired on the next run.",
  "edit: use `dry_run: true` for complex multi-range changes, high-value work, or when asked. Skip `dry_run` on standard edits to avoid extra turns. Dry-run diffs grant no new anchors.",
];

function quoted(keys: string[]): string {
  return keys.map((key) => `"${key}"`).join(", ");
}

function sanitizePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let s = value.trim();
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith("<|>") && s.endsWith("<|>") && s.length > 6) {
      s = s.slice(3, -3).trim();
      changed = true;
    }
    if (s.startsWith("│") && s.endsWith("│") && s.length > 2) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    if (s.startsWith("|") && s.endsWith("|") && s.length > 2) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith("`") && s.endsWith("`"))
    ) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    if (s.startsWith("<|>")) {
      s = s.slice(3).trim();
      changed = true;
    }
    if (s.endsWith("<|>")) {
      s = s.slice(0, -3).trim();
      changed = true;
    }
  }
  return s.length > 0 ? s : null;
}

/**
 * An item is legal only on set EQUALITY with one of the four shapes below, never a superset — a
 * legacy key, an `op` field, both payloads or neither all refuse.
 */
const ITEM_KEY_SETS: readonly (readonly string[])[] = [
  ["anchor_from", "anchor_to", "text"],
  ["anchor_from", "anchor_to", "at", "text"],
  ["anchor_from", "anchor_to", "text", "range"],
  ["anchor_from", "anchor_to", "at", "text", "range"],
  ["anchor_from", "anchor_to", "text_ref"],
  ["anchor_from", "anchor_to", "at", "text_ref"],
  ["anchor_from", "anchor_to", "text_ref", "range"],
  ["anchor_from", "anchor_to", "at", "text_ref", "range"],
];

function keySetEquals(keys: Set<string>, shape: readonly string[]): boolean {
  if (keys.size !== shape.length) return false;
  return shape.every((key) => keys.has(key));
}

function isLegalItemKeySet(keys: Set<string>): boolean {
  return ITEM_KEY_SETS.some((shape) => keySetEquals(keys, shape));
}

const AT_SPELLINGS = ["in-place", "before", "after"] as const satisfies readonly Placement[];

// Ref: docs/.archive_adrs/0036-optional-wire-fields-declared-nullable.md
function isAbsentValue(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

/**
 * ONE fold site for the declaration and the stored item: the optional slots and the nested
 * `file` fold together, so no second fold site can store what the gate did not read.
 */
function foldAbsentSlots(item: Record<string, unknown>): Record<string, unknown> {
  const folded: Record<string, unknown> = { ...item };
  for (const key of ["text", "text_ref", "at", "range"] as const) {
    if (isAbsentValue(folded[key])) delete folded[key];
  }
  if (isRec(folded.text_ref)) {
    const reference: Record<string, unknown> = { ...folded.text_ref };
    if (isAbsentValue(reference.file)) delete reference.file;
    folded.text_ref = reference;
  }
  return folded;
}
function analyzeItem(value: unknown, index: number): string | undefined {
  if (!isRec(value)) {
    return `edit[${index}] must be an object: ${ITEM_SHAPE}.`;
  }
  const keys = new Set(Object.keys(value));
  const hasText = keys.has("text");
  const hasRef = keys.has("text_ref");
  if (!isLegalItemKeySet(keys)) {
    if (hasText && hasRef) {
      return (
        `edit[${index}] carries both "text" and "text_ref" fields: choose exactly one payload field per item (${ITEM_SHAPE}). ` +
        `Choice A (literal content): Keep "text" and delete "text_ref" from the JSON object. ` +
        `Choice B (copy/cut served span): keep "text_ref" and delete "text" from the JSON object.`
      );
    }
    const payloadKeys = new Set(["anchor_from", "anchor_to", "at", "text", "text_ref", "range"]);
    const offending = [...keys].filter((key) => !payloadKeys.has(key));
    const missing = ["anchor_from", "anchor_to"].filter((key) => !keys.has(key));
    const clauses: string[] = [];
    if (offending.length > 0) clauses.push(`unsupported field(s) ${quoted(offending)}`);
    if (missing.length > 0) clauses.push(`missing required field(s) ${quoted(missing)}`);
    if (!hasText && !hasRef) {
      const named = clauses.length > 0 ? `${clauses.join(";")} — ` : "";
      return (
        `edit[${index}] carries no payload (neither "text" nor "text_ref" fields): ${named}choose exactly one payload field per item (${ITEM_SHAPE}) — ` +
        `supply the "text" field (authored content) OR the "text_ref" field (served span).`
      );
    }
    return `edit[${index}] has ${clauses.join(";")} (${ITEM_SHAPE}).`;
  }
  const { anchor_from, anchor_to, at, text, text_ref, range } = value;
  if (typeof anchor_from !== "string" || typeof anchor_to !== "string") {
    return `edit[${index}] "anchor_from"/"anchor_to" must be bare ${HASH_LEN}-char hash anchor strings copied from served output (before │): both anchors are required, so null is not a value here.`;
  }
  if (!isAbsentValue(at)) {
    if (at === "in_place") {
      return `edit[${index}] "at" was "in_place" — the canonical spelling is "in-place": "at" must be "in-place", "before" or "after".`;
    }
    if (typeof at !== "string" || !(AT_SPELLINGS as readonly string[]).includes(at)) {
      return `edit[${index}] "at" must be "in-place", "before" or "after" when present.`;
    }
  }
  if (!isAbsentValue(range)) {
    if (!isRec(range)) {
      return `edit[${index}] "range" must be { from, to } with 1-based inclusive integers, or null.`;
    }
    const rangeOffending = Object.keys(range).filter((key) => key !== "from" && key !== "to");
    if (rangeOffending.length > 0) {
      return `edit[${index}] "range" has unsupported field(s) ${quoted(rangeOffending)}; it is { from, to }.`;
    }
    const { from, to } = range;
    if (
      typeof from !== "number" ||
      typeof to !== "number" ||
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 1 ||
      to < 1
    ) {
      return `edit[${index}] "range" must carry 1-based inclusive integer "from" and "to" lines.`;
    }
    if (from > to) {
      return `edit[${index}] "range" must satisfy "from" <= "to" (reversed anchors are healed before the range is reported).`;
    }
  }

  if (hasText) {
    if (typeof text !== "string") {
      return `edit[${index}] "text" must be a string with \\n line separators, not an array. An empty string deletes the range.`;
    }
    return undefined;
  }
  if (!isRec(text_ref)) {
    return `edit[${index}] "text_ref" must be an object { anchor_from, anchor_to, file?, mode }.`;
  }
  const refKeys = new Set(Object.keys(text_ref));
  if (!refKeys.has("mode")) {
    return `edit[${index}] "text_ref" requires "mode": "copy" or "cut".`;
  }
  const refBase = new Set(["anchor_from", "anchor_to", "file", "mode"]);
  const refOffending = [...refKeys].filter((key) => !refBase.has(key));
  if (refOffending.length > 0) {
    return `edit[${index}] "text_ref" has unsupported field(s) ${quoted(refOffending)}; it is { anchor_from, anchor_to, file?, mode }.`;
  }
  const { mode } = text_ref;
  if (mode !== "copy" && mode !== "cut") {
    return `edit[${index}] "text_ref" "mode" must be "copy" or "cut": "mode" is required, so null is not a value here.`;
  }
  const refFile = text_ref.file;
  if ("file" in text_ref && typeof refFile !== "string") {
    return `edit[${index}] "text_ref" "file" must be a string naming the served file to read from — omit "file" to reference this file.`;
  }
  if (refFile === "") {
    return `edit[${index}] "text_ref" "file" must name a served file to read from — an empty string is not a path (omit "file" to reference this file).`;
  }
  if (typeof text_ref.anchor_from !== "string" || typeof text_ref.anchor_to !== "string") {
    return `edit[${index}] "text_ref" "anchor_from"/"anchor_to" must be bare ${HASH_LEN}-char hash anchor strings copied from the served output of the file they name: both anchors are required, so null is not a value here.`;
  }
  return undefined;
}

// Ref: docs/.archive_adrs/0028-correlated-multifile-cut-transaction-durability.md
/**
 * The single admission analyzer shared by `editRequestFrom` (normReq), `prepareEditArguments` and
 * `assertReq` (ticket-04): every entry point rejects the same inputs with the same message, so the
 * tool seam and the engine seam cannot drift apart.
 */
type Admission = { ok: true; request: PreAdmissionRequest } | { ok: false; message: string };

function analyzeRequest(input: unknown): Admission {
  if (!isRec(input)) {
    return { ok: false, message: `Edit request is not an object. ${EDIT_SHAPE_LINE}` };
  }
  const rec = input as Record<string, unknown>;
  const rootBase = new Set(["file", "edits", "mode", "dry_run"]);
  const rootOffending = Object.keys(rec).filter((key) => !rootBase.has(key));
  if (rootOffending.length > 0) {
    return {
      ok: false,
      message:
        `Edit request has unsupported field(s) ${quoted(rootOffending)}; it is exactly ` +
        `{ file, edits: [{ anchor_from, anchor_to, text | text_ref[, at] }, ...], mode?: "general" | "literal", dry_run?: boolean }.`,
    };
  }
  let mode: EditMode | undefined;
  if ("mode" in rec && !isAbsentValue(rec.mode)) {
    if (rec.mode !== "general" && rec.mode !== "literal") {
      return {
        ok: false,
        message: `Edit request "mode" must be "general" or "literal" (absent means "general"). ${EDIT_SHAPE_LINE}`,
      };
    }
    mode = rec.mode;
  }
  let dryRun: boolean | undefined;
  if ("dry_run" in rec && !isAbsentValue(rec.dry_run)) {
    if (typeof rec.dry_run !== "boolean") {
      return {
        ok: false,
        message: `Edit request "dry_run" must be a boolean (absent means false). ${EDIT_SHAPE_LINE}`,
      };
    }
    dryRun = rec.dry_run;
  }
  if (!("file" in rec)) {
    return {
      ok: false,
      message: `Edit request requires "file" (the text file to edit). ${EDIT_SHAPE_LINE}`,
    };
  }
  const sanitized = sanitizePath(rec.file);
  if (sanitized === null) {
    return {
      ok: false,
      message: `Edit request "file" must be a non-empty string path to a text file. ${EDIT_SHAPE_LINE}`,
    };
  }
  if (!("edits" in rec) || !Array.isArray(rec.edits) || rec.edits.length === 0) {
    return {
      ok: false,
      message: `Edit request requires a non-empty "edits" array. ${EDIT_SHAPE_LINE}`,
    };
  }
  const file = sanitized;
  const items = rec.edits as unknown[];
  const failures: string[] = [];
  const edited: EditItem[] = [];
  for (let index = 0; index < items.length; index++) {
    const raw = items[index];
    const item = isRec(raw) ? foldAbsentSlots(raw) : raw;
    const refusal = analyzeItem(item, index);
    if (refusal !== undefined) {
      failures.push(refusal);
      continue;
    }
    // SAFETY: `analyzeItem` just admitted this raw record — every field it reads validated, so the
    // SAFETY: item has the `EditItem` shape; TypeScript cannot narrow a `Record<string, unknown>` member.
    edited.push(item as unknown as EditItem);
  }
  if (failures.length > 0) {
    return { ok: false, message: failures.join(" ") };
  }
  const request: PreAdmissionRequest = { file, edits: edited };
  if (mode !== undefined) request.mode = mode;
  if (dryRun !== undefined) request.dry_run = dryRun;
  return { ok: true, request };
}

export function editRequestFrom(input: unknown): PreAdmissionRequest | undefined {
  const admitted = analyzeRequest(input);
  return admitted.ok ? admitted.request : undefined;
}

function normalizedItemFrom(item: EditItem): NormalizedEditItem {
  const at = item.at ?? "in-place";
  const payload: DesiredContent =
    item.text_ref !== undefined
      ? { kind: "reference", span: item.text_ref, mode: item.text_ref.mode }
      : item.text === ""
        ? { kind: "empty" }
        : { kind: "literal", text: item.text ?? "" };
  return {
    target: { anchor_from: item.anchor_from, anchor_to: item.anchor_to },
    at,
    payload,
  };
}

export function normReq(input: unknown): NormReqResult {
  const admitted = analyzeRequest(input);
  // SAFETY: input is unvalidated at admission — cast to NormReqResult preserves runtime value for caller validation, narrowed by analyzeRequest refusing invalid shapes
  if (!admitted.ok) return input as NormReqResult;
  const items = admitted.request.edits.map(normalizedItemFrom);
  const record: Record<string, unknown> & { file: string; edits: NormalizedEditItem[] } = {
    file: admitted.request.file,
    edits: items,
  };
  if (admitted.request.mode !== undefined) record.mode = admitted.request.mode;
  record.dry_run = admitted.request.dry_run ?? false;
  Object.defineProperty(record, normalizedEdit, {
    value: true,
    enumerable: false,
  });
  return record;
}

export function prepareEditArguments(args: unknown): Record<string, unknown> {
  const admitted = analyzeRequest(args);
  if (admitted.ok) {
    // SAFETY: `analyzeRequest` built this value from the validated record and admitted it, so the
    // SAFETY: widening back to the record shape the schema accepts is sound; the caller consumes it as validated.
    return admitted.request as unknown as Record<string, unknown>;
  }
  throw new DomainError("E_BAD_PAYLOAD", { message: admitted.message });
}

export function getPreviewInput(args: unknown): { file: string; edits: EditItem[] } | null {
  const req = editRequestFrom(args);
  if (!req) return null;
  return req;
}

/**
 * Defense in depth for direct engine callers: the producer-only `range` metadata never crosses the
 * admission boundary. `prepareArguments` sets it; `normReq` drops it from the normalized item, and
 * this keeps a caller that skipped `prepareArguments` from carrying it inward at all.
 */
export function stripEditRanges(input: unknown): RawPayload {
  if (!isRec(input) || !Array.isArray(input.edits)) return input as RawPayload;
  let changed = false;
  const edits = input.edits.map((item) => {
    if (!isRec(item) || !("range" in item)) return item;
    changed = true;
    const copy = { ...item };
    delete copy.range;
    return copy;
  });
  return (changed ? { ...input, edits } : input) as RawPayload;
}
const ROOT_KS = new Set(["file", "edits", "mode", "dry_run"]);

const PLACEMENTS = ["in-place", "before", "after"] as const satisfies readonly Placement[];

function isPlacementValue(value: string): value is Placement {
  return (PLACEMENTS as readonly string[]).includes(value);
}

function isNormalizedEditItem(value: unknown): value is NormalizedEditItem {
  if (!isRec(value)) return false;
  const { target, at, payload } = value;
  if (!isRec(target)) return false;
  if (typeof target.anchor_from !== "string" || typeof target.anchor_to !== "string") return false;
  if (typeof at !== "string" || !isPlacementValue(at)) return false;
  if (!isRec(payload)) return false;
  if (payload.kind === "empty") return true;
  if (payload.kind === "literal") return typeof payload.text === "string";
  if (payload.kind === "reference") {
    return (
      isRec(payload.span) &&
      typeof payload.span.anchor_from === "string" &&
      typeof payload.span.anchor_to === "string" &&
      (payload.mode === "copy" || payload.mode === "cut")
    );
  }
  return false;
}

export function assertReq(request: unknown): asserts request is NormalizedEditRequest {
  if (!isNormalizedEdit(request)) {
    const admitted = analyzeRequest(request);
    if (!admitted.ok) {
      throw new DomainError("E_BAD_PAYLOAD", { message: admitted.message });
    }
    throw new DomainError("E_BAD_PAYLOAD", {
      message:
        "Edit request reached assertReq without normReq: the engine consumes the normalized shape. " +
        EDIT_SHAPE_LINE,
    });
  }

  rejectUnknownFields(
    request,
    ROOT_KS,
    "Edit request",
    'Pass "file" (the text file to edit), "edits", optional "mode" ("general" | "literal"), and optional "dry_run" (boolean).',
  );

  const modeValue = (request as Record<string, unknown>).mode;
  if (modeValue !== undefined && modeValue !== "general" && modeValue !== "literal") {
    throw new DomainError("E_BAD_PAYLOAD", {
      message:
        'Edit request "mode" must be "general" or "literal" (absent means "general"). ' +
        EDIT_SHAPE_LINE,
    });
  }
  const dryRunValue = (request as Record<string, unknown>).dry_run;
  if (dryRunValue !== undefined && typeof dryRunValue !== "boolean") {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'Edit request "dry_run" must be a boolean (absent means false). ' + EDIT_SHAPE_LINE,
    });
  }

  if (!Array.isArray(request.edits) || request.edits.length === 0) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'Edit request requires a non-empty "edits" array.',
    });
  }

  for (let index = 0; index < request.edits.length; index++) {
    const item = request.edits[index];
    if (!isNormalizedEditItem(item)) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Edit request edits[${index}] must be { target, at, payload } with exactly one payload: text content, a served-span reference with mode "copy" or "cut", or a deletion (no content).`,
      });
    }
    if (item.payload.kind === "literal" && item.payload.text === "") {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Edit request edits[${index}] "text" must carry at least one line; "text": "" is the deletion payload. Nothing was written.`,
      });
    }
  }
}
