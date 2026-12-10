import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inStoreScope } from "../store-lifecycle.js";
import { createBashHooks } from "./bash.js";
import { resetBashViewNotice } from "./bash-notice.js";
import { createEditHooks } from "./edit.js";
import { createSessionStartHooks } from "./session.js";
import type { LifecycleDeps, ServedBlocks, ToolContext, ToolResultEvent } from "./types.js";
import { createWriteHooks } from "./write.js";

export type { ToolContext, ToolResultEvent, LifecycleDeps } from "./types.js";

/**
 * The lifecycle hooks. Every seam is best-effort: a failed mirror, refusal clear, auto-read or compound
 * render is reported to the diagnostics log and dropped, never raised, because interception must not break
 * a tool that already ran. A search prefix that does not resolve is likewise skipped, not refused.
 */
export function createLifecycleHooks(overrides: Partial<LifecycleDeps> = {}): {
  onSessionStart: (event: unknown, ctx: ToolContext) => Promise<void>;
  onToolResult: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks; details?: unknown } | undefined>;
  onWrite: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks; details?: unknown } | undefined>;
  onEdit: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks } | undefined>;
  onBash: (
    event: ToolResultEvent,
    ctx: ToolContext,
  ) => Promise<{ content: ServedBlocks; details?: unknown } | undefined>;
} {
  const session = createSessionStartHooks(overrides);
  const write = createWriteHooks(overrides);
  const edit = createEditHooks(overrides);
  const bash = createBashHooks(overrides);

  function handleSessionStart(event: unknown, ctx: ToolContext): Promise<void> {
    return inStoreScope(() => {
      resetBashViewNotice();
      return session.onSessionStart(event, ctx);
    });
  }

  function handleToolResult(
    event: ToolResultEvent,
    ctx: ToolContext,
  ): Promise<{ content: ServedBlocks; details?: unknown } | undefined> {
    return inStoreScope(() => handleToolResultUnscoped(event, ctx));
  }

  async function handleToolResultUnscoped(
    event: ToolResultEvent,
    ctx: ToolContext,
  ): Promise<{ content: ServedBlocks; details?: unknown } | undefined> {
    if (event.isError) return undefined;
    if (event.toolName === "write") {
      return write.onWrite(event, ctx);
    }
    if (event.toolName === "edit" || event.toolName === "undo_last_edit") {
      return edit.onEdit(event, ctx);
    }
    if (event.toolName === "bash") {
      return bash.onBash(event, ctx);
    }
    return undefined;
  }

  return {
    onSessionStart: handleSessionStart,
    onToolResult: handleToolResult,
    onWrite: write.onWrite,
    onEdit: edit.onEdit,
    onBash: bash.onBash,
  };
}

export function registerLifecycleHooks(
  pi: ExtensionAPI,
  overrides: Partial<LifecycleDeps> = {},
): ReturnType<typeof createLifecycleHooks> {
  const hooks = createLifecycleHooks(overrides);
  // SAFETY: ExtensionAPI on() typed for known events — string-key widening validated by lifecycle hook contract
  // SAFETY: string-key widening for session_start
  (pi as unknown as { on: (e: string, h: unknown) => void }).on(
    "session_start",
    // SAFETY: onSessionStart handler tuple overload — cast to never validated by handleSessionStart signature
    hooks.onSessionStart as unknown as never,
  );
  // SAFETY: ExtensionAPI on() typed for known events — string-key widening for tool_result delegation
  (pi as unknown as { on: (e: string, h: unknown) => void }).on(
    "tool_result",
    // SAFETY: onToolResult handler tuple overload — cast to never validated by handleToolResult signature
    hooks.onToolResult as unknown as never,
  );
  return hooks;
}
