import {
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Store } from "../store/index.js";
import {
  decodeTrace,
  encodeTrace,
  isCompressedTrace,
  isTraceFile,
} from "./read.js";

export interface CompressOptions {
  /** Only compress requests that ended before this instant. */
  olderThanMs: number;
  /** zstd/gzip level used for the sweep. */
  level: number;
  /** Files modified within this window may still be written by the proxy. */
  liveWindowMs: number;
  dryRun: boolean;
  now?: number;
}

export interface CompressSummary {
  candidates: number;
  compressed: number;
  skipped: number;
  failed: number;
  bytesBefore: number;
  bytesAfter: number;
}

export const DEFAULT_COMPRESS_LEVEL = 3;
// The proxy appends to a trace file for the life of the request, then closes
// it. A generous window keeps clock skew and long streaming responses safe.
export const DEFAULT_LIVE_WINDOW_MS = 60 * 60 * 1000;

// Off-hot-path sweep: every finished request older than the cutoff is
// re-encoded in place. Order matters — write the compressed sibling, prove it
// round-trips, point the row at it, and only then unlink the original, so a
// crash at any step leaves a readable trace.
export function compressTraces(
  store: Store,
  opts: CompressOptions,
): CompressSummary {
  const now = opts.now ?? Date.now();
  const summary: CompressSummary = {
    candidates: 0,
    compressed: 0,
    skipped: 0,
    failed: 0,
    bytesBefore: 0,
    bytesAfter: 0,
  };

  const cutoff = new Date(now - opts.olderThanMs).toISOString();
  for (const target of store.traceFilesToCompress(cutoff)) {
    const file = target.trace_file;
    summary.candidates++;
    if (!file || !isTraceFile(file) || isCompressedTrace(file)) {
      summary.skipped++;
      continue;
    }
    if (!existsSync(file)) {
      summary.skipped++;
      continue;
    }
    if (now - statSync(file).mtimeMs < opts.liveWindowMs) {
      summary.skipped++;
      continue;
    }

    try {
      const raw = readFileSync(file);
      const { data, extension } = encodeTrace(raw, opts.level);
      summary.bytesBefore += raw.length;
      summary.bytesAfter += data.length;
      if (opts.dryRun) {
        summary.compressed++;
        continue;
      }

      const compressed = `${file}${extension}`;
      writeFileSync(compressed, data, { mode: 0o600 });
      if (!decodeTrace(readFileSync(compressed)).equals(raw)) {
        unlinkSync(compressed);
        summary.failed++;
        summary.bytesAfter -= data.length;
        continue;
      }
      store.setTraceFile(target.id, compressed);
      unlinkSync(file);
      summary.compressed++;
    } catch (err) {
      summary.failed++;
      console.error(`compress: ${file} failed: ${(err as Error).message}`);
    }
  }
  return summary;
}
