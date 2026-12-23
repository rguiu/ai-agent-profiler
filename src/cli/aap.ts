#!/usr/bin/env node
import { createRequire } from "node:module";
import { ConfigError, loadConfig } from "../config/index.js";
import { advise } from "./advise.js";
import { analyzeClaude } from "./analyze-claude.js";
import { checkRegressions } from "./check.js";
import { cleanup } from "./cleanup.js";
import { commands } from "./commands.js";
import { compareSessions } from "./compare.js";
import { compress } from "./compress.js";
import { demo } from "./demo.js";
import { doctor } from "./doctor.js";
import { exportSession } from "./export.js";
import { health } from "./health.js";
import { hook } from "./hook.js";
import { idleGaps } from "./idle-gaps.js";
import { importTranscripts } from "./import-cmd.js";
import { index } from "./index-cmd.js";
import { install } from "./install.js";
import { mcp } from "./mcp.js";
import { parse } from "./parse.js";
import { pricing } from "./pricing.js";
import { reportSession } from "./report.js";
import { route } from "./route.js";
import { run } from "./run.js";
import { searchCli } from "./search.js";
import { statusline } from "./statusline.js";
import { serve } from "./serve.js";
import { sessions } from "./sessions.js";
import { tag } from "./tag.js";
import { top } from "./top.js";
import { usage } from "./usage.js";

const require = createRequire(import.meta.url);

function printVersion(): void {
  try {
    const pkg = require("../../package.json") as { version?: string };
    console.log(pkg.version ?? "unknown");
  } catch {
    console.log("unknown");
  }
}

function printHelp(): void {
  console.log(`aap — AI Agent Profiler

Usage:
  aap demo             Seed synthetic sessions and show what aap finds (no agent needed)
  aap install          Set up ~/.aap/config.toml from the example config
  aap doctor           Check config, storage, port, agent and parse health
  aap serve            Start the profiler proxy
  aap route [--write]  Point agents at the proxy via their own config (no wrapper)
  aap run <agent>      Launch an agent through the profiler
  aap parse [--all]    Derive metrics from captured traces
  aap pricing          Inspect the cost model (list | check | suggest)
  aap usage [--days N] Daily/model spend summary (ccusage-style)
  aap top              Live view of the newest session (--once, --json)
  aap statusline       One-line spend/cache summary for a shell status bar
  aap index [--all]    Build the full-text search index from captured traces
  aap compress         Compress old traces in place (default >7d; --dry-run)
  aap import           Import agent transcripts (Claude Code, opencode, Codex, Gemini)
  aap search <query>   Search indexed history (prompts, responses, tools, errors)
  aap sessions         List captured sessions (rm <id> to delete)
  aap cleanup          Delete old/empty/orphaned data (default 90 days; --dry-run)
  aap health [id]      Session health and issue detection (cache, errors, harness)
  aap advise           Cross-session priorities (what to fix first)
  aap commands         Break down shell commands by token cost
  aap tag <id> k=v     Tag a session with metadata (e.g. verify=pass)
  aap report <id>      Single-file HTML session report (--out <file>, --open)
  aap export <id>      Export a session report (Markdown; --json for JSON)
  aap compare <ids...> Compare sessions, or --by model|client|harness|project
  aap check --baseline <tag> --current <tag>  Check regression thresholds (exit 0/1)
  aap analyze-claude <id>  Inspect a Claude Code transcript (read-only; savings)
  aap hook install     Install tool-output filtering wrappers
  aap idle-gaps [--json] Bucket request idle gaps to assess cache TTL upgrade viability
  aap mcp              Start an MCP server for agent introspection
  aap config           Print the resolved configuration
  aap help             Show this help
`);
}

async function main(argv: string[]): Promise<void> {
  const command = argv[0];
  switch (command) {
    case "serve":
      serve(argv.slice(1));
      return;
    case "run":
      await run(argv.slice(1));
      return;
    case "route":
      await route(argv.slice(1));
      return;
    case "parse":
      await parse(argv.slice(1));
      return;
    case "pricing":
      pricing(argv.slice(1));
      return;
    case "usage":
      usage(argv.slice(1));
      return;
    case "index":
      await index(argv.slice(1));
      return;
    case "compress":
      compress(argv.slice(1));
      return;
    case "import":
      importTranscripts(argv.slice(1));
      return;
    case "search":
      searchCli(argv.slice(1));
      return;
    case "cleanup":
      cleanup(argv.slice(1));
      return;
    case "sessions":
      sessions(argv.slice(1));
      return;
    case "health":
      health(argv.slice(1));
      return;
    case "advise":
      advise(argv.slice(1));
      return;
    case "commands":
      commands(argv.slice(1));
      return;
    case "top":
      top(argv.slice(1));
      return;
    case "statusline":
      statusline(argv.slice(1));
      return;
    case "tag":
      tag(argv.slice(1));
      return;
    case "report":
      reportSession(argv.slice(1));
      return;
    case "export":
      exportSession(argv.slice(1));
      return;
    case "check":
      checkRegressions(argv.slice(1));
      return;
    case "compare":
      compareSessions(argv.slice(1));
      return;
    case "analyze-claude":
      analyzeClaude(argv.slice(1));
      return;
    case "demo":
      await demo(argv.slice(1));
      return;
    case "install":
      install();
      return;
    case "doctor":
      await doctor(argv.slice(1));
      return;
    case "hook":
      hook(argv.slice(1));
      return;
    case "idle-gaps":
      idleGaps(argv.slice(1));
      return;
    case "mcp":
      await mcp();
      return;
    case "config":
      console.log(JSON.stringify(loadConfig(), null, 2));
      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printHelp();
      return;
    case "--version":
    case "-v":
    case "version":
      printVersion();
      return;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  if (err instanceof ConfigError) {
    console.error(err.message);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
});
