import { open as fsOpen, stat as fsStat } from "node:fs/promises";
import { fileTypeFromBuffer } from "file-type";
import { MAX_BYTES, SNIFF_BYTES } from "../constants.js";
import { DomainError } from "../domain-errors.js";

const IMG_TYPES = new Set<string>(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/**
 * Single-read ceiling (#454): at or under this size the whole file is read in one
 * allocated buffer; above it, decoding streams in 256 KiB chunks so memory stays
 * bounded by the chunk plus the materialized text, never by a second full copy
 * taken chunk-by-chunk at sniff size. The `MAX_BYTES` stat refusal still fires
 * before any read, so a 100 MB file is refused early either way.
 */
const SINGLE_READ_MAX_BYTES = 1024 * 1024;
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
  /** Raw file bytes, retained only when the caller asked (#454); absent otherwise. */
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
  /** Retain the raw bytes on the returned text file (#454), for suspect checks and window decode. */
  retainRawBytes?: boolean;
  /**
   * Read raw bytes without decoding (`text` is `""`); the caller decodes via
   * `decodeUtf8RawBytes`/`decodeRawWindows`. Binary/directory verdicts are unchanged.
   */
  rawOnly?: boolean;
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
        ...(options?.retainRawBytes === true || options?.rawOnly === true
          ? { rawBytes: new Uint8Array(0), newlineCount: 0 }
          : {}),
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
    const retainRaw = options?.retainRawBytes === true || options?.rawOnly === true;
    if (retainRaw) {
      const rawBytes = await readRawBytes(fileHandle, pathStat.size);
      const newlineCount = countNewlineBytes(rawBytes);
      if (options?.maxLines !== undefined && newlineCount > options.maxLines) {
        throw new DomainError("E_LARGE_FILE", {
          path: options.displayPath ?? filePath,
          limitKind: "lines",
          limit: options.maxLines,
        });
      }
      if (options?.rawOnly === true) {
        return { kind: "text", text: "", stats: pathStat, rawBytes, newlineCount };
      }
      const decoded = decodeUtf8RawBytes(rawBytes);
      return {
        kind: "text",
        text: decoded.text,
        stats: pathStat,
        ...(decoded.hadUtf8DecodeErrors ? { hadUtf8DecodeErrors: true as const } : {}),
        rawBytes,
        newlineCount,
      };
    }

    const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
    let utf8Suspect = false;
    let newlineCount = 0;
    const parts: string[] = [];
    function trackRawNewlines(chunk: Uint8Array): void {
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
      trackRawNewlines(chunk);
      const decoded = decoder.decode(chunk, { stream });
      if (!utf8Suspect && decoded.includes("\uFFFD")) utf8Suspect = true;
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
    // Ref: docs/spec/search-and-read-evolution.md — no re-read for the suspect check: valid UTF-8 round-trips byte-length-exactly, lossy decode does not (same edge as the former re-encode comparison).
    const hadUtf8DecodeErrors = utf8Suspect && Buffer.byteLength(text, "utf-8") !== pathStat.size;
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

async function readRawBytes(
  handle: Awaited<ReturnType<typeof fsOpen>>,
  size: number,
): Promise<Uint8Array> {
  const buffer = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      Math.min(size - filled, SINGLE_READ_MAX_BYTES),
      filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === size ? buffer : buffer.subarray(0, filled);
}

/** Lossy UTF-8 decode of retained raw bytes, with the decode-error verdict the
 * streaming path reaches via re-encoded byte length (#454). `ignoreBOM: true`
 * matches the load path: a BOM survives as `\uFEFF` for the decode pass to strip. */
export function decodeUtf8RawBytes(raw: Uint8Array): {
  text: string;
  hadUtf8DecodeErrors: boolean;
} {
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(raw);
  const hadUtf8DecodeErrors =
    text.includes("\uFFFD") && !Buffer.from(text, "utf-8").equals(Buffer.from(raw));
  return { text, hadUtf8DecodeErrors };
}

/** Raw terminator census (#454): LF/CR counts and the split-line total, from bytes
 * alone — `splitCount` equals `splitLines(decoded).length` on the LF-only path. */
export interface RawLineScan {
  lfCount: number;
  crCount: number;
  splitCount: number;
  hasBom: boolean;
}

export function scanRawLineBytes(raw: Uint8Array): RawLineScan {
  let lfCount = 0;
  let crCount = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0x0a) lfCount++;
    else if (raw[i] === 0x0d) crCount++;
  }
  const splitCount = raw.length === 0 ? 1 : raw[raw.length - 1] === 0x0a ? lfCount : lfCount + 1;
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  return { lfCount, crCount, splitCount, hasBom };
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
  const parts: string[] = [];
  const lineTexts = new Map<number, string>();
  let hadUtf8DecodeErrors = false;
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push("\n".repeat(range.start - cursor));
    const startOff = starts.get(range.start);
    const endOff = ends.get(range.end - 1);
    if (startOff !== undefined && endOff !== undefined && range.end > range.start) {
      const segment = raw.subarray(startOff, endOff);
      const text = decoder.decode(segment);
      if (text.includes("\uFFFD") && !Buffer.from(text, "utf-8").equals(Buffer.from(segment))) {
        hadUtf8DecodeErrors = true;
      }
      parts.push(text);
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
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < scan.splitCount) parts.push("\n".repeat(scan.splitCount - cursor));
  return {
    syntheticText: parts.join(""),
    lineTexts,
    lfCount: scan.lfCount,
    crCount: scan.crCount,
    splitCount: scan.splitCount,
    hadUtf8DecodeErrors,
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
