/**
 * CAND-13: the refusal tally's release seam.
 *
 * `refusalTally` is the one production instance, so the release must free exactly the
 * session the shutdown ctx names — derived through `sessionKeyFor`, never a captured key —
 * and a teardown may never reject the host's `session_shutdown`. Both cases run on unique
 * session keys because the singleton outlives the test.
 */
import { describe, expect, it } from "vitest";
import {
  refusalTally,
  registerRefusalTallyRelease,
} from "../../src/served-session/refusal-tally.js";

type ShutdownHandler = (event: unknown, ctx: unknown) => unknown;

function capturingPi(): {
  pi: Parameters<typeof registerRefusalTallyRelease>[0];
  handler: () => ShutdownHandler;
} {
  const handlers = new Map<string, ShutdownHandler[]>();
  // SAFETY: the double records registrations; `index.ts` proves the registrar against the real ExtensionAPI.
  const pi = {
    on(event: string, handler: ShutdownHandler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as Parameters<typeof registerRefusalTallyRelease>[0];
  return {
    pi,
    handler: () => {
      const registered = handlers.get("session_shutdown") ?? [];
      expect(registered).toHaveLength(1);
      return registered[0]!;
    },
  };
}

describe("refusal tally release on session_shutdown", () => {
  it("session_shutdown releases the ending session's refusal counts", () => {
    const { pi, handler } = capturingPi();
    registerRefusalTallyRelease(pi);
    const shutdown = handler();
    const path = "/tmp/refusal-release-seam.txt";
    const refused = "Ab3X│hello";
    const endingKey = "sess-release-seam-ending";
    const otherKey = "sess-release-seam-other";

    expect(refusalTally.trackWrite(endingKey, path, refused)).toBe(1);
    expect(refusalTally.trackWrite(endingKey, path, refused)).toBe(2);
    expect(refusalTally.trackWrite(otherKey, path, refused)).toBe(1);

    shutdown(
      { type: "session_shutdown", reason: "quit" },
      { sessionManager: { getSessionId: () => endingKey } },
    );

    expect(refusalTally.trackWrite(endingKey, path, refused)).toBe(1);
    expect(refusalTally.trackWrite(otherKey, path, refused)).toBe(2);
  });

  it("a shutdown handler that cannot read the session key is contained", () => {
    const { pi, handler } = capturingPi();
    registerRefusalTallyRelease(pi);
    const shutdown = handler();
    const path = "/tmp/refusal-release-contained.txt";
    const refused = "Ab3X│hello";
    const otherKey = "sess-release-contained-other";

    expect(refusalTally.trackWrite(otherKey, path, refused)).toBe(1);

    expect(() =>
      shutdown(
        { type: "session_shutdown", reason: "quit" },
        {
          sessionManager: {
            getSessionId: () => {
              throw new Error("no session");
            },
          },
        },
      ),
    ).not.toThrow();

    expect(refusalTally.trackWrite(otherKey, path, refused)).toBe(2);
  });
});
