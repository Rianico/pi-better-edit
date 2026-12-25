import { open as fsOpen, stat as fsStat } from "node:fs/promises";
import { fileTypeFromBuffer } from "file-type";
import { MAX_BYTES, SNIFF_BYTES } from "../constants.js";
import { DomainError } from "../domain-errors.js";
import { walkLines } from "./line-walker.js";

const IMG_TYPES = new Set<string>(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/**
 * Raw-retention ceiling (#454 round-1): a `rawOnly` load retains the file bytes
 * only when the `stat(2)` size is at or under this ceiling, so a window decode
 * can run from memory. Above it the load still scans incrementally (newline
 * count + UTF-8 validity, aborting `E_LARGE_FILE` mid-stream) but retains no
 * buffer; callers that then need the text re-read through the streaming path.
 * The `MAX_BYTES` stat refusal still fires before any read.
 */
const RAW_RETAIN_MAX_BYTES = 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;

const TEXT_TYPES = new Set<string>([
  "application/rtf",
  "application/xml",
  "application/x-ms-regedit",
]);

function isUtf32LE(sample: Uint8Array): boolean {
  return (
    sample.length >= 4 &&
    sample[0] === 0xff &&
    sample[1] === 0xfe &&
    sample[2] === 0x00 &&
    sample[3] === 0x00
  );
}
function isUtf32BE(sample: Uint8Array): boolean {
  return (
    sample.length >= 4 &&
    sample[0] === 0x00 &&
    sample[1] === 0x00 &&
    sample[2] === 0xfe &&
    sample[3] === 0xff
  );
}
function isUtf16LE(sample: Uint8Array): boolean {
  return sample.length >= 2 && sample[0] === 0xff && sample[1] === 0xfe;
}
function isUtf16BE(sample: Uint8Array): boolean {
  return sample.length >= 2 && sample[0] === 0xfe && sample[1] === 0xff;
}
function detectTextBom(sample: Uint8Array): string | undefined {
  if (isUtf32LE(sample)) return "UTF-32LE";
  if (isUtf32BE(sample)) return "UTF-32BE";
  if (isUtf16LE(sample)) return "UTF-16LE";
  if (isUtf16BE(sample)) return "UTF-16BE";
  return undefined;
}

function isTextType(mimeType: string): boolean {
  return mimeType.startsWith("text/") || TEXT_TYPES.has(mimeType);
}
function mimeToLFile(mime: string | undefined): LFile | undefined {
  if (mime === undefined || isTextType(mime)) return undefined;
  if (IMG_TYPES.has(mime)) return { kind: "image", mimeType: mime };
  return { kind: "binary", description: mime };
}

/** Snapshot identity and size: the only `fs.Stats` fields this codebase reads. */
export interface FileStats {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface LFileText {
  kind: "text";
  text: string;
  stats?: FileStats;
  hadUtf8DecodeErrors?: true;
  /** Raw file bytes, retained only on a `rawOnly` load at or under the retention ceiling (#454). */
  rawBytes?: Uint8Array;
  /** Raw `0x0a` byte count, counted before decode when raw bytes were read (#454). */
  newlineCount?: number;
}

export type LFile =
  | { kind: "directory" }
  | { kind: "image"; mimeType: string }
  | LFileText
  | { kind: "binary"; description: string };

export interface LoadFileOptions {
  maxLines?: number;
  displayPath?: string;
  /**
   * Read raw bytes without decoding (`text` is `""`); the caller decodes via
   * `decodeUtf8RawBytes`/`decodeRawWindows`. Binary/directory verdicts are unchanged.
   */
  rawOnly?: boolean;
}

/**
 * Incremental exact UTF-8 validator (#454 round-1): a DFA over raw bytes, fed
 * chunk by chunk during the load scan. Rejects overlong forms, surrogates,
 * code points past U+10FFFF, stray continuations, and a truncated final
 * sequence — the cases a decoded-length comparison misses (e.g. `F0 90 80`
 * decodes to one U+FFFD, exactly 3 bytes, the same length as the input).
 * Once invalid, the verdict stays invalid; scanning continues so newline
 * counting and the `E_LARGE_FILE` abort are unaffected.
 */
class Utf8Validator {
  valid = true;
  private remaining = 0;
  private lo = 0x80;
  private hi = 0xbf;

  feedByte(byte: number): void {
    if (this.remaining === 0) {
      if (byte < 0x80) return;
      if (byte >= 0xc2 && byte <= 0xdf) this.expect(1, 0x80, 0xbf);
      else if (byte === 0xe0) this.expect(2, 0xa0, 0xbf);
      else if (byte === 0xed) this.expect(2, 0x80, 0x9f);
      else if (byte === 0xf0) this.expect(3, 0x90, 0xbf);
      else if (byte === 0xf4) this.expect(3, 0x80, 0x8f);
      else if ((byte >= 0xe1 && byte <= 0xef) || (byte >= 0xf1 && byte <= 0xf3))
        this.expect(byte >= 0xf1 ? 3 : 2, 0x80, 0xbf);
      else this.valid = false;
      return;
    }
    if (byte < this.lo || byte > this.hi) {
      this.valid = false;
      this.remaining = 0;
      return;
    }
    this.remaining--;
    this.lo = 0x80;
    this.hi = 0xbf;
  }

  feed(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) this.feedByte(bytes[i]!);
  }

  finish(): boolean {
    return this.valid && this.remaining === 0;
  }

  private expect(remaining: number, lo: number, hi: number): void {
    this.remaining = remaining;
    this.lo = lo;
    this.hi = hi;
  }
}

export async function loadFileKindAndText(
  filePath: string,
  options?: LoadFileOptions,
): Promise<LFile> {
  const pathStat = await fsStat(filePath);
  if (pathStat.isDirectory()) {
    return { kind: "directory" };
  }
  if (!pathStat.isFile()) {
    return {
      kind: "binary",
      description: "unsupported file type",
    };
  }
  if (pathStat.size > MAX_BYTES) {
    return {
      kind: "binary",
      description: `file exceeds ${MAX_BYTES} byte limit`,
    };
  }

  const fileHandle = await fsOpen(filePath, "r");
  try {
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fileHandle.read(buffer, 0, SNIFF_BYTES, 0);
    if (bytesRead === 0) {
      return {
        kind: "text",
        text: "",
        stats: pathStat,
        ...(options?.rawOnly === true ? { rawBytes: new Uint8Array(0), newlineCount: 0 } : {}),
      };
    }

    const sample = buffer.subarray(0, bytesRead);
    const textBom = detectTextBom(sample);
    if (textBom) {
      return {
        kind: "binary",
        description: `${textBom} encoded text`,
      };
    }
    const detectedMimeType = (await fileTypeFromBuffer(sample))?.mime;
    const mimeFile = mimeToLFile(detectedMimeType);
    if (mimeFile) return mimeFile;
    if (options?.rawOnly === true) {
      // Ref: docs/spec/search-and-read-evolution.md — bounded raw scan (#454 round-1): read to EOF
      const validator = new Utf8Validator();
      let newlineCount = 0;
      let retaining = pathStat.size <= RAW_RETAIN_MAX_BYTES;
      const retainedParts: Uint8Array[] = retaining ? [sample] : [];
      let retainedBytes = retaining ? sample.byteLength : 0;
      const scanChunk = (chunk: Uint8Array): void => {
        validator.feed(chunk);
        newlineCount += countNewlineBytes(chunk);
        if (options.maxLines !== undefined && newlineCount > options.maxLines) {
          throw new DomainError("E_LARGE_FILE", {
            path: options.displayPath ?? filePath,
            limitKind: "lines",
            limit: options.maxLines,
          });
        }
      };
      scanChunk(sample);
      const chunkBuffer = Buffer.alloc(STREAM_CHUNK_BYTES);
      let position = bytesRead;
      while (true) {
        const { bytesRead: chunkBytesRead } = await fileHandle.read(
          chunkBuffer,
          0,
          STREAM_CHUNK_BYTES,
          position,
        );
        if (chunkBytesRead === 0) break;
        const chunk = chunkBuffer.subarray(0, chunkBytesRead);
        scanChunk(chunk);
        if (retaining) {
          retainedBytes += chunkBytesRead;
          if (retainedBytes > RAW_RETAIN_MAX_BYTES) {
            retaining = false;
            retainedParts.length = 0;
          } else {
            retainedParts.push(Buffer.from(chunk));
          }
        }
        position += chunkBytesRead;
      }
      const hadUtf8DecodeErrors = !validator.finish();
      return {
        kind: "text",
        text: "",
        stats: pathStat,
        newlineCount,
        ...(hadUtf8DecodeErrors ? { hadUtf8DecodeErrors: true as const } : {}),
        ...(retaining
          ? {
              rawBytes:
                retainedParts.length === 1
                  ? retainedParts[0]!
                  : Buffer.concat(retainedParts.map((part) => Buffer.from(part))),
            }
          : {}),
      };
    }

    const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
    const validator = new Utf8Validator();
    let newlineCount = 0;
    const parts: string[] = [];
    function scanChunk(chunk: Uint8Array): void {
      validator.feed(chunk);
      if (options?.maxLines === undefined) return;
      newlineCount += countNewlineBytes(chunk);
      if (newlineCount > options.maxLines) {
        throw new DomainError("E_LARGE_FILE", {
          path: options.displayPath ?? filePath,
          limitKind: "lines",
          limit: options.maxLines,
        });
      }
    }
    function decodeChunk(chunk: Uint8Array, stream: boolean): string {
      scanChunk(chunk);
      const decoded = decoder.decode(chunk, { stream });
      return decoded;
    }

    parts.push(decodeChunk(sample, true));
    const chunkBuffer = Buffer.alloc(STREAM_CHUNK_BYTES);
    let position = bytesRead;
    while (true) {
      const { bytesRead: chunkBytesRead } = await fileHandle.read(
        chunkBuffer,
        0,
        STREAM_CHUNK_BYTES,
        position,
      );
      if (chunkBytesRead === 0) break;
      parts.push(decodeChunk(chunkBuffer.subarray(0, chunkBytesRead), true));
      position += chunkBytesRead;
    }
    parts.push(decodeChunk(new Uint8Array(0), false));

    const text = parts.join("");
    // Ref: docs/spec/search-and-read-evolution.md — exact DFA verdict over the raw chunks (no decoded-length proxy, which misses truncations that re-encode to the same byte length).
    const hadUtf8DecodeErrors = !validator.finish();
    return {
      kind: "text",
      text,
      stats: pathStat,
      ...(hadUtf8DecodeErrors ? { hadUtf8DecodeErrors: true as const } : {}),
    };
  } finally {
    await fileHandle.close();
  }
}

/** Count raw `0x0a` bytes (#454): counted before any UTF-8 decode, so the line cap
 * and stat-hit verification never pay a decoded-string scan. A `0x0a` byte only ever
 * decodes to `\n` (multi-byte sequences never contain it), so counts match the
 * former decoded-char count exactly. */
function countNewlineBytes(bytes: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a) count++;
  return count;
}

/** Lossy UTF-8 decode of retained raw bytes, with the exact DFA decode-error
 * verdict (#454 round-1). `ignoreBOM: true` matches the load path: a BOM
 * survives as `\uFEFF` for the decode pass to strip. */
export function decodeUtf8RawBytes(raw: Uint8Array): {
  text: string;
  hadUtf8DecodeErrors: boolean;
} {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(raw);
  const validator = new Utf8Validator();
  validator.feed(raw);
  const hadUtf8DecodeErrors = !validator.finish();
  return { text, hadUtf8DecodeErrors };
}

/** Raw terminator census (#454): LF/CR counts and the split-line total, from bytes
 * alone — `splitCount` equals `splitLines(decoded).length` on the LF-only path. */
export interface RawLineScan {
  lfCount: number;
  crCount: number;
  splitCount: number;
  hasBom: boolean;
  /** File-level exact UTF-8 validity over ALL raw bytes, window or not (#454 round-1). */
  hadUtf8DecodeErrors: boolean;
}

export function scanRawLineBytes(raw: Uint8Array): RawLineScan {
  let lfCount = 0;
  let crCount = 0;
  const validator = new Utf8Validator();
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i]!;
    validator.feedByte(byte);
    if (byte === 0x0a) lfCount++;
    else if (byte === 0x0d) crCount++;
  }
  const splitCount = raw.length === 0 ? 1 : raw[raw.length - 1] === 0x0a ? lfCount : lfCount + 1;
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  return { lfCount, crCount, splitCount, hasBom, hadUtf8DecodeErrors: !validator.finish() };
}

/**
 * Window-only decode for a stat-hit page (#454): scans raw bytes once, decodes ONLY
 * the requested merged ranges (line starts are char boundaries — they follow a
 * `0x0a` or file start), and returns a synthetic text carrying those lines at their
 * true positions with empty lines elsewhere, plus per-line texts. The caller gates
 * on `crCount`/`hasBom`/`splitCount` and falls back to full decode on any mismatch.
 */
export interface RawWindowDecode {
  syntheticText: string;
  lineTexts: Map<number, string>;
  lfCount: number;
  crCount: number;
  splitCount: number;
  hadUtf8DecodeErrors: boolean;
}

export function decodeRawWindows(
  raw: Uint8Array,
  ranges: readonly { start: number; end: number }[],
): RawWindowDecode {
  const scan = scanRawLineBytes(raw);
  const wantedStarts = new Set(ranges.map((range) => range.start));
  const wantedEnds = new Set(ranges.map((range) => range.end - 1));
  const starts = new Map<number, number>();
  const ends = new Map<number, number>();
  if (wantedStarts.has(0)) starts.set(0, 0);
  let line = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== 0x0a) continue;
    if (wantedEnds.has(line)) ends.set(line, i);
    line++;
    if (wantedStarts.has(line)) starts.set(line, i + 1);
  }
  if (wantedEnds.has(line)) ends.set(line, raw.length);

  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  const lineTexts = new Map<number, string>();
  for (const range of ranges) {
    const startOff = starts.get(range.start);
    const endOff = ends.get(range.end - 1);
    if (startOff !== undefined && endOff !== undefined && range.end > range.start) {
      const segment = raw.subarray(startOff, endOff);
      const text = decoder.decode(segment);
      let segLine = range.start + 1;
      let segStart = 0;
      for (;;) {
        const segBreak = text.indexOf("\n", segStart);
        lineTexts.set(segLine, text.slice(segStart, segBreak === -1 ? text.length : segBreak));
        if (segBreak === -1) break;
        segLine++;
        segStart = segBreak + 1;
      }
    }
  }
  // Ref: docs/spec/search-and-read-evolution.md — exact splitCount-sized emitter (#454 round-1): one slot per split line joined by `\n` plus the trailing terminator when the last byte is LF; padding-by-repeated-newlines lost terminators at segment edges.
  const syntheticParts: string[] = [];
  for (let index = 0; index < scan.splitCount; index++) {
    if (index > 0) syntheticParts.push("\n");
    syntheticParts.push(lineTexts.get(index + 1) ?? "");
  }
  if (raw.length > 0 && raw[raw.length - 1] === 0x0a) syntheticParts.push("\n");
  const syntheticText = syntheticParts.join("");
  if (walkLines(syntheticText).total !== scan.splitCount) {
    throw new Error("synthetic window text line total diverges from the raw split count");
  }
  return {
    syntheticText,
    lineTexts,
    lfCount: scan.lfCount,
    crCount: scan.crCount,
    splitCount: scan.splitCount,
    hadUtf8DecodeErrors: scan.hadUtf8DecodeErrors,
  };
}

/**
 * The non-printable control characters of the I2 byte-view notice (spec §6): C0 except the three
 * text whitespaces (\t, \n, \r) that render as layout, plus DEL and the C1 block. These are the
 * code points that reach the model invisibly, so a verbatim read names them instead of escaping
 * them — see docs/spec/search-and-read-evolution.md §6.
 */
// eslint-disable-next-line no-control-regex -- these code points ARE the notice's subject.
const NON_PRINTABLE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

export interface ControlCharReport {
  /** Total occurrences, not distinct code points. */
  count: number;
  /** Distinct `U+XXXX` spellings, in first-encounter order. */
  codes: string[];
}

/** Scans emitted text for invisible control characters, reporting what a notice should name. */
export function scanControlChars(text: string): ControlCharReport {
  const codes: string[] = [];
  let count = 0;
  for (const char of text) {
    if (!NON_PRINTABLE_CONTROL_RE.test(char)) continue;
    count++;
    const code = `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
    if (!codes.includes(code)) codes.push(code);
  }
  return { count, codes };
}
