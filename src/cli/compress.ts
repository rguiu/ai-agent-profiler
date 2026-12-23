import { loadConfig } from "../config/index.js";
import { openStore } from "../store/index.js";
import {
  compressTraces,
  DEFAULT_COMPRESS_LEVEL,
  DEFAULT_LIVE_WINDOW_MS,
} from "../trace/compress.js";
import { parseDuration } from "./duration.js";

const DEFAULT_OLDER_THAN = "7d";

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function compress(args: string[]): void {
  const config = loadConfig();
  const store = openStore(config.storage.dir);

  try {
    const dryRun = args.includes("--dry-run");
    const json = args.includes("--json");

    const olderThanArg =
      args.find((a) => a.startsWith("--older-than=")) ??
      (args.includes("--older-than")
        ? `--older-than=${args[args.indexOf("--older-than") + 1] ?? ""}`
        : undefined);
    const olderThanValue = olderThanArg
      ? olderThanArg.split("=")[1]
      : DEFAULT_OLDER_THAN;
    const olderThanMs = olderThanValue ? parseDuration(olderThanValue) : null;
    if (olderThanMs === null) {
      console.error(
        `Invalid --older-than "${olderThanValue ?? ""}". Use e.g. 7d or 2w.`,
      );
      process.exitCode = 2;
      return;
    }

    const levelArg =
      args.find((a) => a.startsWith("--level=")) ??
      (args.includes("--level")
        ? `--level=${args[args.indexOf("--level") + 1] ?? ""}`
        : undefined);
    const level = levelArg
      ? parseInt(levelArg.split("=")[1] ?? "", 10)
      : DEFAULT_COMPRESS_LEVEL;
    if (isNaN(level) || level < 1 || level > 22) {
      console.error(`Invalid --level. Use a number between 1 and 22.`);
      process.exitCode = 2;
      return;
    }

    const summary = compressTraces(store, {
      olderThanMs,
      level,
      liveWindowMs: DEFAULT_LIVE_WINDOW_MS,
      dryRun,
    });

    if (json) {
      console.log(JSON.stringify({ ...summary, dryRun }, null, 2));
      return;
    }

    if (summary.candidates === 0) {
      console.log(
        `No finished requests older than ${olderThanValue}. Nothing to do.`,
      );
      return;
    }

    if (dryRun) console.log("Dry run — no files changed.");
    console.log(
      `  candidate requests: ${summary.candidates}` +
        `  compressed: ${summary.compressed}` +
        `  skipped: ${summary.skipped}` +
        `  failed: ${summary.failed}`,
    );
    console.log(
      `  bytes: ${formatBytes(summary.bytesBefore)} -> ${formatBytes(summary.bytesAfter)}` +
        ` (saved ${formatBytes(summary.bytesBefore - summary.bytesAfter)})`,
    );
  } finally {
    store.close();
  }
}
