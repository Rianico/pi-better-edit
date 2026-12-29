import { commitServe } from "../served-session/serve-commit.js";
import { snapshotHashFor } from "../snapshot-store";
import type { ServedRow } from "../serve-render.js";
import { notifyBashViewOnce } from "./bash-notice.js";
import type { BashDeps, ToolContext } from "./types.js";

/** One page of a bash serve: the leased rows and the exact normalized content they were leased from. */
export interface BashServeEntry {
  path: string;
  servedRows: ServedRow[];
  content: string;
}

/**
 * The shared serve epilogue for every bash auto-read seam: commit each page as
 * a diff-recorded `rows` serve bound to its content snapshot, then fire the
 * once-per-session interception notice a single time after the last commit.
 */
export async function commitBashServe(
  deps: BashDeps,
  ctx: ToolContext,
  serves: readonly BashServeEntry[],
): Promise<void> {
  const sessionKey = deps.sessionKeyFor(ctx);
  for (const serve of serves) {
    await commitServe({
      sessionKey,
      path: serve.path,
      servedRows: serve.servedRows,
      contentHash: snapshotHashFor(serve.content),
      spans: { kind: "rows" },
      source: "auto-read",
      content: serve.content,
      record: { kind: "diff" },
      recorder: deps.recordDiffServes,
    });
  }
  notifyBashViewOnce(ctx, sessionKey);
}
