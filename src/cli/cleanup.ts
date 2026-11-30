import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { loadConfig } from "../config/index.js";
import { openSearchStore, type SearchStore } from "../search/index.js";
import { openStore, type SessionSummary } from "../store/index.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Deliberately longer than Claude Code's own 30-day transcript retention: data
// that survived this long is worth keeping, and deleting it is irreversible.
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_KEEP = 100;

function parseDuration(arg: string): number | null {
  const m = arg.match(/^(\d+)\s*(d|day|days|w|week|weeks)$/i);
  if (!m) return null;
  const n = parseInt(m[1]!, 10);
  const unit = m[2]!.toLowerCase();
  if (unit === "w" || unit === "week" || unit === "weeks")
    return n * 7 * 24 * 60 * 60 * 1000;
  return n * 24 * 60 * 60 * 1000;
}

function daysAgo(ms: number): Date {
  return new Date(Date.now() - ms);
}

function parseKeep(arg: string): number | null {
  const n = parseInt(arg, 10);
  if (isNaN(n) || n <= 0) return null;
  return n;
}

function printSession(s: SessionSummary): void {
  const cost = s.cost ? `$${s.cost.toFixed(4)}` : "$0";
  const date = s.last_seen_at ?? s.started_at ?? "unknown";
  console.log(
    `  ${s.id.slice(0, 8)}  reqs=${s.request_count}  cost=${cost}  last=${date}`,
  );
}

export function cleanup(args: string[]): void {
  const config = loadConfig();
  const store = openStore(config.storage.dir);
  const searchStore: SearchStore | null = config.search.enabled
    ? openSearchStore(config.storage.dir)
    : null;

  try {
    const dryRun = args.includes("--dry-run");
    const allModes = args.includes("--all");

    const olderThanArg = args.find((a) => a.startsWith("--older-than="));
    const olderThanValue = olderThanArg
      ? olderThanArg.split("=")[1]
      : args.find((a) => a === "--older-than")
        ? args[args.indexOf("--older-than") + 1]
        : undefined;
    const olderThanMs = olderThanValue ? parseDuration(olderThanValue) : null;

    const keepArg = args.find((a) => a.startsWith("--keep="));
    const keepValue = keepArg
      ? keepArg.split("=")[1]
      : args.find((a) => a === "--keep")
        ? args[args.indexOf("--keep") + 1]
        : undefined;
    const keepN = keepValue ? parseKeep(keepValue) : null;

    const empty = args.includes("--empty");
    const orphaned = args.includes("--orphaned");

    const modesSpecified = [!!olderThanMs, !!keepN, empty, orphaned].filter(
      Boolean,
    ).length;

    if (!allModes && modesSpecified === 0) {
      console.error(
        "Usage: aap cleanup [options]\n" +
          "\n" +
          "Options:\n" +
          `  --older-than <N>d  Delete sessions older than N days (default: ${DEFAULT_RETENTION_DAYS}d; e.g. 30d, 2w)\n` +
          "  --keep <N>         Keep only the N most recent sessions\n" +
          "  --empty            Remove sessions that have zero requests\n" +
          "  --orphaned         Remove trace files with no corresponding session\n" +
          "  --all              Run all cleanup modes\n" +
          "  --dry-run          Preview what would be deleted without actually deleting\n",
      );
      process.exitCode = 1;
      return;
    }

    if (dryRun) console.log("[dry-run] No data will be deleted.\n");

    const tracesDir = join(config.storage.dir, "traces");

    // ---- age-based ----
    if (allModes || olderThanMs) {
      const cutoff = olderThanMs
        ? daysAgo(olderThanMs)
        : daysAgo(DEFAULT_RETENTION_DAYS * DAY_MS);
      const candidates = store.listSessions().filter((s) => {
        const last = s.last_seen_at ?? s.started_at;
        if (!last) return false;
        return new Date(last) < cutoff;
      });
      console.log(
        `Sessions older than ${cutoff.toISOString().slice(0, 10)}: ${candidates.length}`,
      );
      for (const s of candidates) {
        printSession(s);
        if (!dryRun) {
          store.deleteSession(s.id);
          rmSync(join(tracesDir, s.id), { recursive: true, force: true });
          searchStore?.deleteSession(s.id);
        }
      }
      if (!dryRun && candidates.length > 0)
        console.log(`Deleted ${candidates.length} sessions.`);
      console.log();
    }

    // ---- keep most recent ----
    if (allModes || keepN) {
      const n = keepN ?? DEFAULT_KEEP;
      const all = store.listSessions(); // already sorted last_seen_at DESC
      const toDelete = all.slice(n);
      console.log(
        `Keeping ${Math.min(all.length, n)} most recent sessions. Removing: ${toDelete.length}`,
      );
      for (const s of toDelete) {
        printSession(s);
        if (!dryRun) {
          store.deleteSession(s.id);
          rmSync(join(tracesDir, s.id), { recursive: true, force: true });
          searchStore?.deleteSession(s.id);
        }
      }
      if (!dryRun && toDelete.length > 0)
        console.log(`Deleted ${toDelete.length} sessions.`);
      console.log();
    }

    // ---- empty sessions ----
    if (allModes || empty) {
      const emptySessions = store
        .listSessions()
        .filter((s) => s.request_count === 0);
      console.log(`Empty sessions (0 requests): ${emptySessions.length}`);
      for (const s of emptySessions) {
        printSession(s);
        if (!dryRun) {
          store.deleteSession(s.id);
          rmSync(join(tracesDir, s.id), { recursive: true, force: true });
          searchStore?.deleteSession(s.id);
        }
      }
      if (!dryRun && emptySessions.length > 0)
        console.log(`Deleted ${emptySessions.length} sessions.`);
      console.log();
    }

    // ---- orphaned trace files ----
    if (allModes || orphaned) {
      const sessionIds = new Set(store.listSessions().map((s) => s.id));
      let orphanCount = 0;

      if (existsSync(tracesDir)) {
        for (const entry of readdirSync(tracesDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;

          // orphaned session directory (no DB record)
          if (!sessionIds.has(entry.name)) {
            const fullPath = join(tracesDir, entry.name);
            const size = dirSize(fullPath);
            console.log(`  orphan dir: ${entry.name} (${formatBytes(size)})`);
            if (!dryRun) {
              rmSync(fullPath, { recursive: true, force: true });
            }
            orphanCount++;
          } else {
            // session exists but check for orphaned .ndjson files inside
            const sessionDir = join(tracesDir, entry.name);
            const dbRequestIds = getSessionTraceFiles(store, entry.name);

            for (const file of readdirSync(sessionDir)) {
              if (!file.endsWith(".ndjson")) continue;
              const filePath = join(sessionDir, file);
              const fullPath = resolve(filePath);
              if (!dbRequestIds.has(fullPath) && !dbRequestIds.has(filePath)) {
                const size = statSync(filePath).size;
                console.log(
                  `  orphan file: ${relative(config.storage.dir, filePath)} (${formatBytes(size)})`,
                );
                if (!dryRun) {
                  rmSync(filePath, { force: true });
                }
                orphanCount++;
              }
            }
          }
        }
      }

      console.log(`Orphaned items: ${orphanCount}`);
      if (!dryRun && orphanCount > 0)
        console.log(`Removed ${orphanCount} orphaned items.`);
      console.log();
    }

    if (dryRun) {
      console.log("[dry-run] Run again without --dry-run to apply changes.");
    }
  } finally {
    store.close();
    searchStore?.close();
  }
}

function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        total += dirSize(full);
      } else if (entry.isFile()) {
        total += statSync(full).size;
      }
    }
  } catch {
    // directory may have been removed mid-scan
  }
  return total;
}

function getSessionTraceFiles(
  store: ReturnType<typeof openStore>,
  sessionId: string,
): Set<string> {
  const files = store.getSessionTraceFiles(sessionId);
  return new Set(files.map((f) => resolve(f)));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
