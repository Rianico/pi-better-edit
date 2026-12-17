/** SAFETY: Edit tool — thin adapter over deep EditTool + TuiPresenter.
 *
 * Clean Architecture: this module is the Interface Adapter seam.
 * It owns the pi ToolDefinition wiring only; Use Case lives in EditTool,
 * Framework (pi TUI) lives in TuiPresenter.
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { resolve } from "node:path";
import {
  prepareEditArguments,
  EDIT_DESCRIPTION,
  type NormalizedEditRequest,
  type EditItem,
  editToolSchema,
  editItemSchema,
  anchorFromSchema,
  anchorToSchema,
  editFileSchema,
  editModeSchema,
  assertReq,
} from "./payload-contract.js";
import { withPayloadSubject } from "./domain-errors.js";
import { attributePayloadSubject } from "./error-envelope.js";
import { createEditTool, type PreviewContext } from "./edit-tool.js";
import { createTuiPresenter } from "./tui-presenter.js";
import { loadP, loadGuide } from "./prompts.js";
import type { EditDetails } from "./edit-response.js";
import type { RPreview, RRState } from "./edit-render.js";
import { inStoreScope, scopedTool } from "./store-lifecycle.js";
import { clearSession, lookupAnchorLine } from "./served-session/index.js";

void EDIT_DESCRIPTION;
/** SAFETY: @deprecated Import from "./payload-contract.js" — payload-contract is the single source (docs/.archive_adrs/0007-merged-edit-payload-hoisted-path.md). */
export { assertReq };
/** SAFETY: @deprecated Import from "./payload-contract.js" — payload-contract is the single source (docs/.archive_adrs/0007-merged-edit-payload-hoisted-path.md). Re-exports retained for compatibility until next MAJOR. `replaceWithSchema` is REMOVED: the ticket-04 wire has no `replace_with` fold. */
export {
  editToolSchema,
  editItemSchema,
  anchorFromSchema,
  anchorToSchema,
  editFileSchema,
  editModeSchema,
};
export { reuseText, reuseMarkdown } from "./tui-presenter.js";

type RangeBox = { from: number; to: number };

type SourceBox = { kind: "none" } | { kind: "box"; from: number; to: number } | { kind: "invalid" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lookupLine(sessionKey: string, path: string, anchor: unknown) {
  return typeof anchor === "string" ? lookupAnchorLine(sessionKey, path, anchor) : undefined;
}

/** A same-file `cut` retires a source span beyond the target boundary, so the box covers both. */
function sameFileCutBox(
  item: Record<string, unknown>,
  sessionKey: string,
  cwd: string,
  targetPath: string,
  snapshot: string,
): SourceBox {
  const reference = isRecord(item.text_ref) ? item.text_ref : undefined;
  if (reference === undefined || reference.mode !== "cut") return { kind: "none" };
  const sourceFile = reference.file;
  if (typeof sourceFile === "string" && resolve(cwd, sourceFile) !== targetPath) {
    return { kind: "none" };
  }
  const from = lookupLine(sessionKey, targetPath, reference.anchor_from);
  const to = lookupLine(sessionKey, targetPath, reference.anchor_to);
  if (from === undefined || to === undefined) return { kind: "invalid" };
  if (from.snapshot !== snapshot || to.snapshot !== snapshot) return { kind: "invalid" };
  return { kind: "box", from: Math.min(from.line, to.line), to: Math.max(from.line, to.line) };
}

function rangeForItem(
  item: Record<string, unknown>,
  file: string,
  sessionKey: string,
  cwd: string,
): RangeBox | null {
  const targetPath = resolve(cwd, file);
  const from = lookupLine(sessionKey, targetPath, item.anchor_from);
  const to = lookupLine(sessionKey, targetPath, item.anchor_to);
  if (from === undefined || to === undefined || from.snapshot !== to.snapshot) return null;
  const at = item.at;
  let min: number;
  let max: number;
  if (at === "before" || at === "after") {
    if (from.line !== to.line) return null;
    min = from.line;
    max = from.line;
  } else {
    min = Math.min(from.line, to.line);
    max = Math.max(from.line, to.line);
  }
  const source = sameFileCutBox(item, sessionKey, cwd, targetPath, from.snapshot);
  if (source.kind === "invalid") return null;
  if (source.kind === "box") {
    min = Math.min(min, source.from);
    max = Math.max(max, source.to);
  }
  return { from: min, to: max };
}

/**
 * Delete-then-set `range` on every admitted item: a model-supplied value is never merged, and a
 * miss, mixed snapshot, unresolved anchor, or dry run reads as `null` (no signal).
 */
export function applyEditRanges(
  prepared: Record<string, unknown>,
  sessionKey: string | undefined,
  cwd: string | undefined,
): Record<string, unknown> {
  const edits = prepared.edits;
  if (!Array.isArray(edits)) return prepared;
  const file = prepared.file;
  const dryRun = prepared.dry_run === true;
  const ranged = edits.map((item) => {
    if (!isRecord(item)) return item;
    const copy: Record<string, unknown> = { ...item };
    delete copy.range;
    copy.range =
      dryRun || sessionKey === undefined || cwd === undefined || typeof file !== "string"
        ? null
        : rangeForItem(copy, file, sessionKey, cwd);
    return copy;
  });
  return { ...prepared, edits: ranged };
}

/** The wire item (ticket-04): exactly one payload — `text` or `text_ref` — plus optional `at`. */
export type EditParams = EditItem;

export type EditRequest = NormalizedEditRequest;

export async function compPreview(
  request: unknown,
  cwd: string,
  ctx: PreviewContext,
): Promise<RPreview> {
  const tool = createEditTool();
  return inStoreScope(() => tool.preview(request, cwd, ctx));
}

type ToolDef = ToolDefinition<TSchema, EditDetails, RRState> & {
  renderShell?: "default" | "self";
  /**
   * Cancels the preview this tool armed: a pending debounce timer never fires, and a compute already
   * running is generation-guarded, so it cannot publish after the cancel. Idempotent.
   */
  cancelArmedPreview(): void;
};

export function buildToolDef(
  getSessionManager?: () => { getSessionId(): string } | undefined,
  getRangeContext?: () => { sessionKey?: string; cwd?: string },
): ToolDef {
  const E_DESC = loadP("../prompts/edit.md");
  const E_SNIPPET = loadP("../prompts/edit-snippet.md");
  const E_GUIDE = loadGuide("../prompts/edit-guidelines.md");
  const parameters = editToolSchema;
  const tool = createEditTool();
  const presenter = createTuiPresenter(
    (req, cwd) => {
      const sessionManager = getSessionManager?.();
      const previewCtx = sessionManager === undefined ? {} : { sessionManager };
      return inStoreScope(() => tool.preview(req, cwd, previewCtx));
    },
    () => getSessionManager?.()?.getSessionId(),
  );
  return {
    name: "edit",
    label: "Edit",
    description: E_DESC,
    parameters,
    promptSnippet: E_SNIPPET,
    promptGuidelines: E_GUIDE,
    prepareArguments: (args: unknown) => {
      try {
        const prepared = prepareEditArguments(args);
        const rangeContext = getRangeContext?.();
        return applyEditRanges(prepared, rangeContext?.sessionKey, rangeContext?.cwd);
      } catch (error) {
        throw withPayloadSubject(error, "edit");
      }
    },
    renderShell: "default",
    cancelArmedPreview: () => presenter.preview.cancelArmed(),
    ...presenter.asToolDef(),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const res = await tool.execute(
          params,
          // SAFETY: pi execute boundary is untyped — ctx narrowed via sessionKeyFor, signal is AbortSignal validated by engine
          signal as AbortSignal | undefined,
          // SAFETY: ctx is untyped at the pi boundary — cast validated by pi's runtime shape
          ctx as unknown as {
            cwd: string;
            sessionManager?: { getSessionId(): string };
          },
        );
        // SAFETY: res is validated tool result after tool.execute — cast to pi ToolDef return type for registration
        return res as unknown as ReturnType<ToolDef["execute"]> extends Promise<infer R>
          ? R
          : never;
      } catch (error) {
        throw attributePayloadSubject(error, "edit");
      }
    },
  };
}

export function regEdit(pi: ExtensionAPI): void {
  let sessionManager: { getSessionId(): string } | undefined;
  let rangeContext: { sessionKey?: string; cwd?: string } = {};
  pi.on("session_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager;
    const sessionKey = ctx.sessionManager?.getSessionId();
    rangeContext = {
      ...(sessionKey !== undefined ? { sessionKey } : {}),
      cwd: ctx.cwd,
    };
  });
  const def = buildToolDef(
    () => sessionManager,
    () => rangeContext,
  );
  pi.registerTool(scopedTool(def));
  pi.on("session_shutdown", () => {
    if (rangeContext.sessionKey !== undefined) clearSession(rangeContext.sessionKey);
    rangeContext = {};
    def.cancelArmedPreview();
  });
}
