import { buildAdvice } from "../advice/index.js";
import { loadConfig } from "../config/index.js";
import { openStore } from "../store/index.js";

function num(value: number): string {
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function advise(args: string[]): void {
  const json = args.includes("--json");
  let days: number | undefined;
  let limit = 10;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--since") {
      const value = Number(args[i + 1]);
      if (Number.isFinite(value) && value > 0) days = value;
      i++;
    } else if (arg === "--limit") {
      const value = Number(args[i + 1]);
      if (Number.isFinite(value) && value > 0) limit = Math.floor(value);
      i++;
    }
  }

  const config = loadConfig();
  const store = openStore(config.storage.dir);
  try {
    const since = days
      ? new Date(Date.now() - days * 86_400_000).toISOString()
      : undefined;
    const result = buildAdvice(store, { since, limit });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const window = days ? `last ${days} day(s)` : "all time";
    console.log(`Advice — ${result.analyzed} session(s), ${window}`);
    if (result.items.length === 0) {
      console.log("  No issues detected.");
      return;
    }

    result.items.forEach((item, index) => {
      console.log(
        `\n${index + 1}. [${item.severity}] ${item.title} — ${item.sessions.length} session(s), ${num(item.occurrences)} occurrence(s)`,
      );
      console.log(`   ${item.detail}`);
      const sessions = item.sessions.slice(0, 3).join(", ");
      const more =
        item.sessions.length > 3 ? ` (+${item.sessions.length - 3} more)` : "";
      console.log(`   sessions: ${sessions}${more}`);
      if (item.requestIds.length > 0) {
        console.log(`   examples: ${item.requestIds.join(", ")}`);
      }
    });
  } finally {
    store.close();
  }
}
