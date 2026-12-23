import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as zlib from "node:zlib";

// Traces are the authoritative record of a request: NDJSON text, written by
// the proxy and read off the hot path by parse / index / API / MCP. They are
// stored either as plain `.ndjson` or compressed to a sibling file
// (`.ndjson.zst`, `.ndjson.gz`). The codec is detected from the file's magic
// bytes rather than recorded in SQLite, so compressed and uncompressed traces
// coexist without a schema migration and a wrong guess is impossible.

const GZIP_MAGIC = 0x1f8b;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

export const PLAIN_TRACE_SUFFIX = ".ndjson";
export const ZSTD_TRACE_SUFFIX = ".ndjson.zst";
export const GZIP_TRACE_SUFFIX = ".ndjson.gz";

const TRACE_SUFFIXES = [
  PLAIN_TRACE_SUFFIX,
  ZSTD_TRACE_SUFFIX,
  GZIP_TRACE_SUFFIX,
] as const;

export function isTraceFile(name: string): boolean {
  return TRACE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

export function isCompressedTrace(name: string): boolean {
  return name.endsWith(ZSTD_TRACE_SUFFIX) || name.endsWith(GZIP_TRACE_SUFFIX);
}

/**
 * Paths to try for a recorded trace. `aap compress` repoints a request, then
 * unlinks the original, so a reader that resolved the row a moment earlier can
 * hold a path that just disappeared. Falling back to the sibling keeps that
 * race harmless without coupling the reader to the compressor.
 */
export function traceCandidates(file: string): string[] {
  if (isCompressedTrace(file)) {
    return [file, file.replace(/\.(zst|gz)$/, "")];
  }
  return [file, `${file}.zst`, `${file}.gz`];
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

interface ZstdCapable {
  zstdDecompressSync?: (buffer: Buffer) => Buffer;
  zstdCompressSync?: (
    buffer: Buffer,
    options?: { params?: Record<number, number> },
  ) => Buffer;
}

function zstdDecompress(buffer: Buffer): Buffer {
  const fn = (zlib as typeof zlib & ZstdCapable).zstdDecompressSync;
  if (!fn) {
    throw new Error(
      "trace is zstd-compressed but this Node build has no node:zlib zstd support (needs Node >= 22.15)",
    );
  }
  return fn(buffer);
}

function zstdCompress(buffer: Buffer, level: number): Buffer {
  const fn = (zlib as typeof zlib & ZstdCapable).zstdCompressSync;
  if (!fn) throw new Error("node:zlib zstd support is unavailable");
  return fn(buffer, {
    params: { [zlib.constants.ZSTD_c_compressionLevel]: level },
  });
}

/** Decode an on-disk trace payload, sniffing the codec from its magic bytes. */
export function decodeTrace(buffer: Buffer): Buffer {
  if (buffer.length >= 2 && buffer.readUInt16BE(0) === GZIP_MAGIC) {
    return zlib.gunzipSync(buffer);
  }
  if (buffer.length >= 4 && ZSTD_MAGIC.every((byte, i) => buffer[i] === byte)) {
    const decoded = zstdDecompress(buffer);
    // node:zlib returns an empty buffer (not an error) for a truncated zstd
    // frame, which would otherwise make a damaged trace look like an empty
    // request. Traces are written as a single frame, so empty output from a
    // non-empty file always means truncation.
    if (buffer.length > 0 && decoded.length === 0) {
      throw new Error("truncated zstd trace: no decompressible frame");
    }
    return decoded;
  }
  return buffer;
}

export function decodeTraceText(buffer: Buffer): string {
  return decodeTrace(buffer).toString("utf8");
}

/**
 * Compress a trace payload, preferring zstd. Node only grew zstd in 22.15, so
 * `engines: >=22` still allows gzip; the reader sniffs either one back.
 */
export function encodeTrace(
  buffer: Buffer,
  level: number,
): { data: Buffer; extension: string } {
  if ((zlib as typeof zlib & ZstdCapable).zstdCompressSync) {
    // Extension only — callers append it to the existing `.ndjson` name.
    return { data: zstdCompress(buffer, level), extension: ".zst" };
  }
  return { data: zlib.gzipSync(buffer, { level }), extension: ".gz" };
}

export function readTraceTextSync(file: string): string {
  let missing: unknown;
  for (const candidate of traceCandidates(file)) {
    try {
      return decodeTraceText(readFileSync(candidate));
    } catch (err) {
      if (!isMissing(err)) throw err;
      missing = err;
    }
  }
  throw missing;
}

export async function readTraceText(file: string): Promise<string> {
  let missing: unknown;
  for (const candidate of traceCandidates(file)) {
    try {
      return decodeTraceText(await readFile(candidate));
    } catch (err) {
      if (!isMissing(err)) throw err;
      missing = err;
    }
  }
  throw missing;
}

export function parseTraceLines<T = unknown>(text: string): T[] {
  const events: T[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) events.push(JSON.parse(trimmed) as T);
  }
  return events;
}

export function readTraceEventsSync<T = unknown>(file: string): T[] {
  return parseTraceLines<T>(readTraceTextSync(file));
}

export async function readTraceEvents<T = unknown>(file: string): Promise<T[]> {
  return parseTraceLines<T>(await readTraceText(file));
}
