import { reportDiagnostic } from "../diagnostics.js";
import { initHasher as defaultInitHasher } from "../hashline/hash-identity.js";
import { pruneMissingAll as defaultPruneMissingAll } from "../snapshot-store";
import type { SessionStartDeps, ToolContext } from "./types.js";

function sessionDefaults(): SessionStartDeps {
  return {
    initHasher: defaultInitHasher,
    pruneMissingAll: defaultPruneMissingAll,
  };
}

/**
 * The session family: hasher init, best-effort prune, and the debug notice. `onSessionStart` is the
 * unscoped handler; the composition root wraps it in `inStoreScope` and re-arms the bash-view
 * notice first, so this module holds no bash-family state.
 */
export function createSessionStartHooks(overrides: Partial<SessionStartDeps> = {}): {
  onSessionStart: (event: unknown, ctx: ToolContext) => Promise<void>;
} {
  const deps: SessionStartDeps = { ...sessionDefaults(), ...overrides };

  async function handleSessionStartUnscoped(_event: unknown, ctx: ToolContext): Promise<void> {
    await deps.initHasher();
    try {
      await deps.pruneMissingAll();
    } catch (err) {
      reportDiagnostic("lifecycle-hooks", "Failed to load or prune hash store:", err);
    }
    const debugValue = process.env.PI_HASHLINE_DEBUG;
    if (debugValue === "1" || debugValue === "true") {
      ctx.ui.notify("Hashline Edit mode active", "info");
    }
  }

  return {
    onSessionStart: handleSessionStartUnscoped,
  };
}
