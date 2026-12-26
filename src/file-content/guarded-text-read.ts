import { open, stat as fsStat } from "node:fs/promises";
import { MAX_BYTES, SERVED_MAX_LINES } from "../constants.js";

/** The stat fields the guarded read needs: regular-file check plus byte size. */
export interface GuardedTextFileStat {
  isFile(): boolean;
  readonly size: number;
}

/** Admission-stat seam for the guarded read; the default is `fs.stat`. */
export type GuardedTextStatFile = (path: string) => Promise<GuardedTextFileStat | undefined>;

/**
 * Guarded text read: regular files up to MAX_BYTES and SERVED_MAX_LINES visible lines. The opened
 * handle is re-stat'ed so a path swapped after the first stat must still be a regular file. Visible
 * lines count each CRLF, lone CR, or LF terminator once (`pendingCR` carries a CR at a chunk boundary
 * into the next chunk so a split CRLF is not counted twice), plus one for a trailing unterminated
 * line in a non-empty file; refusal is strictly above the limit. Bytes 0x0D/0x0A never occur inside a
 * multi-byte UTF-8 sequence, so counting raw bytes before decode is exact. MAX_BYTES alone bounds
 * bytes, not lines, so without this a many-small-lines file would allocate one heading object per
 * line downstream. Any failure declines as `undefined` rather than throwing.
 */
export async function readGuardedTextFile(
  path: string,
  statFile?: GuardedTextStatFile,
): Promise<string | undefined> {
  const stat = statFile ?? fsStat;
  try {
    const stats = await stat(path);
    if (stats === undefined || !stats.isFile() || stats.size > MAX_BYTES) return undefined;
    const handle = await open(path, "r");
    try {
      const openedStats = await handle.stat();
      if (!openedStats.isFile()) return undefined;
      const chunks: Buffer[] = [];
      let total = 0;
      let terminatorCount = 0;
      let pendingCR = false;
      let lastByte = -1;
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_BYTES) return undefined;
        const chunk = buffer.subarray(0, bytesRead);
        lastByte = chunk.at(-1)!;
        let crAt = chunk.indexOf(13);
        let lfAt = chunk.indexOf(10);
        if (pendingCR) {
          pendingCR = false;
          if (lfAt === 0) lfAt = chunk.indexOf(10, 1);
        }
        while (crAt !== -1 || lfAt !== -1) {
          if (lfAt !== -1 && (crAt === -1 || lfAt < crAt)) {
            terminatorCount++;
            if (terminatorCount > SERVED_MAX_LINES) return undefined;
            lfAt = chunk.indexOf(10, lfAt + 1);
            continue;
          }
          terminatorCount++;
          if (terminatorCount > SERVED_MAX_LINES) return undefined;
          const afterCR = crAt + 1;
          if (afterCR >= chunk.length) {
            pendingCR = true;
            break;
          }
          const step = chunk[afterCR] === 10 ? 2 : 1;
          if (step === 2) lfAt = chunk.indexOf(10, crAt + 2);
          crAt = chunk.indexOf(13, crAt + step);
        }
        chunks.push(Buffer.from(chunk));
      }
      let visibleLineCount = terminatorCount;
      if (total > 0 && lastByte !== 10 && lastByte !== 13) visibleLineCount++;
      if (visibleLineCount > SERVED_MAX_LINES) return undefined;
      return Buffer.concat(chunks).toString("utf-8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
