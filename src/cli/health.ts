import { loadConfig } from "../config/index.js";
import { analyzeSessionHealth } from "../health/index.js";
import { openStore } from "../store/index.js";

function shortId(id: string): string {
  // Keep a leading prefix only: it stays a valid argument for
  // `aap health <id>` (resolveSessionId does prefix matching), unlike the
  // old head…tail form which could never be pasted back.
  return id.length <= 20 ? id : id.slice(0, 16);
}

function printHealth(health: ReturnType<typeof analyzeSessionHealth>): void {
  console.log(
    `Session ${health.sessionId} — ${health.status} (score ${health.score})`,
  );
  console.log(
    `  requests ${health.requests} · cache ${Math.round(health.cacheHitRate * 100)}% · errors ${health.errors} · unpriced ${health.unpriced}`,
  );
  if (health.issues.length === 0) {
    console.log("  No issues detected.");
    return;
  }
  for (const issue of health.issues) {
    console.log(`\n  [${issue.severity}] ${issue.title}`);
    console.log(`  ${issue.detail}`);
    if (issue.requestIds?.length) {
      console.log(`  requests: ${issue.requestIds.join(", ")}`);
    }
  }
}

export function health(args: string[]): void {
  const json = args.includes("--json");
  const id = args.find((arg) => !arg.startsWith("--"));
  const config = loadConfig();
  const store = openStore(config.storage.dir);
  try {
    if (id) {
      const sessionId = store.resolveSessionId(id);
      const detail = sessionId ? store.getSession(sessionId) : undefined;
      if (!detail) {
        console.error(`Session "${id}" not found`);
        process.exitCode = 1;
        return;
      }
      const result = analyzeSessionHealth(detail);
      if (json) console.log(JSON.stringify(result, null, 2));
      else printHealth(result);
      return;
    }

    const rows = store.listSessions().slice(0, 25);
    const results = rows
      .map((row) => {
        const detail = store.getSession(row.id);
        return detail ? analyzeSessionHealth(detail) : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    if (json) {
      console.log(JSON.stringify(results, null, 2));
      return;
    }
    if (results.length === 0) {
      console.log("No sessions yet. Run `aap serve` and use an agent.");
      return;
    }
    console.log(
      "session".padEnd(22) +
        "status".padEnd(11) +
        "score".padStart(6) +
        "issues".padStart(8) +
        "  cache",
    );
    for (const result of results) {
      console.log(
        shortId(result.sessionId).padEnd(22) +
          result.status.padEnd(11) +
          String(result.score).padStart(6) +
          String(result.issues.length).padStart(8) +
          `  ${Math.round(result.cacheHitRate * 100)}%`,
      );
    }
    console.log(
      "\nUse `aap health <session-id>` for the issue list, or `--json` for scripts.",
    );
  } finally {
    store.close();
  }
}
