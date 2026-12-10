/**
 * SAFETY: The served refusal tally's one owner. One flat registry keyed
 * `${sessionKey}\0${absolutePath}` — a session's count must never leak into another session
 * refusing the same path, and the `\0` separator is enforced, never assumed, so two scopes
 * cannot fuse. A session-less caller is not tallied at all: a shared fallback bucket would
 * recreate exactly the sharing this keying removes.
 * The 256 bound is on the total, never per session — an entry lives until a committed write
 * clears its path or its session ends while session count is unbounded, so a per-session cap
 * would let a long process grow without limit. Eviction is LRU over `Map` insertion order, and
 * `sessionKey` rides on each entry so `release` is one bounded sweep over that same single
 * order instead of a second session index that could drift from it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { reportDiagnostic } from "../diagnostics.js";
import { sessionKeyFor } from "./session.js";

export const SERVED_REFUSAL_MAX_ENTRIES = 256;

interface RefusalEntry {
  readonly sessionKey: string;
  readonly payload: string;
  readonly count: number;
}

interface RefusalTally {
  trackEdit(
    sessionKey: string,
    absolutePath: string,
    anchorFrom: string,
    anchorTo: string,
    offendingLine: string,
  ): number;
  trackWrite(sessionKey: string, absolutePath: string, offendingLine: string): number;
  clear(sessionKey: string, absolutePath: string): void;
  release(sessionKey: string): void;
  readonly size: number;
}

/**
 * SAFETY: the one encoding of a refusal scope. The `\0` separator is enforced, never
 * assumed: a part carrying one is rejected outright, because two scopes that fused into a
 * single key would silently share a count — the exact defect #132 removed.
 */
function refusalKey(sessionKey: string, absolutePath: string): string {
  if (sessionKey.includes("\0") || absolutePath.includes("\0")) {
    throw new TypeError(
      `Invalid refusal scope: NUL in session key or path (${JSON.stringify(sessionKey)} / ${JSON.stringify(absolutePath)})`,
    );
  }
  return `${sessionKey}\0${absolutePath}`;
}

export function createRefusalTally(): RefusalTally {
  const entries = new Map<string, RefusalEntry>();

  function track(sessionKey: string, absolutePath: string, payload: string): number {
    const key = refusalKey(sessionKey, absolutePath);
    const existing = entries.get(key);
    const count = existing && existing.payload === payload ? existing.count + 1 : 1;
    entries.delete(key);
    entries.set(key, { sessionKey, payload, count });
    while (entries.size > SERVED_REFUSAL_MAX_ENTRIES) {
      for (const oldest of entries.keys()) {
        entries.delete(oldest);
        break;
      }
    }
    return count;
  }

  return {
    trackEdit(sessionKey, absolutePath, anchorFrom, anchorTo, offendingLine) {
      return track(sessionKey, absolutePath, JSON.stringify([anchorFrom, anchorTo, offendingLine]));
    },
    trackWrite(sessionKey, absolutePath, offendingLine) {
      return track(sessionKey, absolutePath, JSON.stringify([offendingLine]));
    },
    clear(sessionKey, absolutePath) {
      entries.delete(refusalKey(sessionKey, absolutePath));
    },
    release(sessionKey) {
      for (const [key, entry] of entries) {
        if (entry.sessionKey === sessionKey) entries.delete(key);
      }
    },
    get size() {
      return entries.size;
    },
  };
}

export const refusalTally: RefusalTally = createRefusalTally();

/**
 * SAFETY: the release seam. `session_shutdown` carries the OUTGOING session's ctx, so the key
 * derives from that ctx's own sessionManager through `sessionKeyFor`, the sole sessionKey
 * authority — never a captured key. A teardown handler must never reject the host, so a
 * failing key read is reported and swallowed; losing the release only leaves ≤256
 * message-only entries resident.
 */
export function registerRefusalTallyRelease(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("session_shutdown", (_event, ctx) => {
    try {
      refusalTally.release(sessionKeyFor(ctx));
    } catch (error) {
      reportDiagnostic("refusal-tally", "session_shutdown release failed:", error);
    }
  });
}
