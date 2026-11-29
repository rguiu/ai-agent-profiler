import { loadConfig } from "../config/index.js";
import { openSearchStore, runTranscriptImport } from "../search/index.js";
import { openStore } from "../store/index.js";

// aap import [--claude] [--opencode] [--codex] [--gemini] [--include-proxied]
// With no source flag, every known source is imported.
const SOURCES = ["--claude", "--opencode", "--codex", "--gemini"] as const;

export function importTranscripts(args: string[]): void {
  const only = SOURCES.filter((flag) => args.includes(flag));
  const pick = (flag: (typeof SOURCES)[number]): boolean =>
    only.length === 0 || args.includes(flag);
  const includeProxied = args.includes("--include-proxied");

  const config = loadConfig();
  const store = openStore(config.storage.dir);
  const search = openSearchStore(config.storage.dir);
  try {
    const summary = runTranscriptImport(store, search, {
      claude: pick("--claude"),
      opencode: pick("--opencode"),
      codex: pick("--codex"),
      gemini: pick("--gemini"),
      includeProxied,
    });
    console.log(
      `claude: ${summary.claudeMessages} message(s) from ${summary.claudeTranscripts} transcript(s)`,
    );
    console.log(
      `opencode: ${summary.opencodeMessages} message(s) from ${summary.opencodeSessions} session(s)` +
        (summary.opencodeSkippedProxied > 0
          ? ` (${summary.opencodeSkippedProxied} skipped — already proxied; use --include-proxied to force)`
          : ""),
    );
    console.log(
      `codex: ${summary.codexMessages} item(s) from ${summary.codexTranscripts} rollout(s)`,
    );
    console.log(
      `gemini: ${summary.geminiMessages} message(s) from ${summary.geminiSessions} session(s)`,
    );
    console.log(`${summary.chunks} new chunk(s)`);
  } finally {
    search.close();
    store.close();
  }
}
