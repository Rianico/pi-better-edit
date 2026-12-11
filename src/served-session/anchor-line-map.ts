/**
 * SAFETY: AnchorLineMap — in-memory anchor line hint for the resolved edit range (#377).
 *
 * Shape: sessionKey -> absolute path -> anchor -> { line, snapshot }. No SQL, no I/O, no async.
 * The writer is the lease grant: `LeaseGrant.lineNumber` is the served line (`ServedLease.
 * served_line_number`), never the index of a sparse serve batch.
 *
 * A stale entry is a hint only. Nothing is admitted from this map: the engine still verifies
 * bytes and refuses a stale anchor, and the read guard re-checks the reported range against its
 * read record. A miss, a retired anchor, or two anchors from different snapshots yields no
 * signal (null), never a guess.
 */
export type AnchorLine = { line: number; snapshot: string };

const sessions = new Map<string, Map<string, Map<string, AnchorLine>>>();

/** Record the served line for one anchor. The newest serve of the anchor wins. */
export function recordAnchorLine(
  sessionKey: string,
  path: string,
  anchor: string,
  line: number,
  snapshot: string,
): void {
  let files = sessions.get(sessionKey);
  if (files === undefined) {
    files = new Map();
    sessions.set(sessionKey, files);
  }
  let anchors = files.get(path);
  if (anchors === undefined) {
    anchors = new Map();
    files.set(path, anchors);
  }
  anchors.set(anchor, { line, snapshot });
}

/** The served line for one anchor, or undefined when this session never served it. */
export function lookupAnchorLine(
  sessionKey: string,
  path: string,
  anchor: string,
): AnchorLine | undefined {
  return sessions.get(sessionKey)?.get(path)?.get(anchor);
}

/** Retire one anchor after the session's lease for it was retired. */
export function retireAnchorLine(sessionKey: string, path: string, anchor: string): void {
  const files = sessions.get(sessionKey);
  const anchors = files?.get(path);
  if (files === undefined || anchors === undefined) return;
  anchors.delete(anchor);
  if (anchors.size === 0) files.delete(path);
  if (files.size === 0) sessions.delete(sessionKey);
}

/** Forget every anchor for one (session, path) pair. */
export function clearPath(sessionKey: string, path: string): void {
  const files = sessions.get(sessionKey);
  if (files === undefined) return;
  files.delete(path);
  if (files.size === 0) sessions.delete(sessionKey);
}

/** Forget every anchor for one session (wipe or shutdown). */
export function clearSession(sessionKey: string): void {
  sessions.delete(sessionKey);
}
