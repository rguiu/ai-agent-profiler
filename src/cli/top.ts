import { loadConfig } from "../config/index.js";
import {
  openStore,
  type SessionRequest,
  type SessionSummary,
  type Store,
  type ToolUsage,
} from "../store/index.js";

export interface TopOptions {
  once: boolean;
  json: boolean;
  sessionId?: string;
  intervalMs: number;
}

export interface TopSnapshot {
  sessionId: string;
  title: string | null;
  client: string | null;
  provider: string | null;
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cost: number;
  lastActivity: string | null;
  tools: ToolUsage[];
  recent: SessionRequest[];
}

function formatInt(value: number | null | undefined): string {
  return Math.round(value ?? 0)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function formatLatency(ms: number | null): string {
  if (ms === null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function pad(value: string, width: number, right = false): string {
  return right ? value.padStart(width) : value.padEnd(width);
}

export function humanAge(ms: number): string {
  if (ms < 0) return "now";
  if (ms < 2000) return "now";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  return `${Math.round(ms / 3_600_000)}h ago`;
}

export function parseTopArgs(args: string[]): TopOptions {
  const intervalIdx = args.indexOf("--interval");
  const parsed = intervalIdx >= 0 ? Number(args[intervalIdx + 1]) : NaN;
  const sessionIdx = args.indexOf("--session");
  return {
    once: args.includes("--once") || args.includes("--json"),
    json: args.includes("--json"),
    sessionId: sessionIdx >= 0 ? args[sessionIdx + 1] : undefined,
    intervalMs: Number.isFinite(parsed) && parsed >= 500 ? parsed : 2000,
  };
}

function pickSession(
  sessions: SessionSummary[],
  wanted?: string,
): SessionSummary | undefined {
  if (!wanted) return sessions[0];
  return (
    sessions.find((session) => session.id === wanted) ??
    sessions.find((session) => session.id.startsWith(wanted))
  );
}

/** Read-only: safe to run next to a live proxy (the store is in WAL mode). */
export function buildSnapshot(
  store: Store,
  wanted?: string,
): TopSnapshot | null {
  const summary = pickSession(store.listSessions(), wanted);
  if (!summary) return null;
  const detail = store.getSession(summary.id);
  const requests = detail?.requests ?? [];
  const last = requests[requests.length - 1];
  return {
    sessionId: summary.id,
    title: summary.title,
    client: summary.client,
    provider: summary.providers?.[0] ?? null,
    requests: requests.length,
    inputTokens: requests.reduce(
      (sum, request) =>
        sum + (request.input_tokens ?? 0) + (request.cached_input_tokens ?? 0),
      0,
    ),
    cachedInputTokens: requests.reduce(
      (sum, request) => sum + (request.cached_input_tokens ?? 0),
      0,
    ),
    outputTokens: requests.reduce(
      (sum, request) => sum + (request.output_tokens ?? 0),
      0,
    ),
    cost: requests.reduce((sum, request) => sum + (request.cost ?? 0), 0),
    lastActivity: last?.ended_at ?? last?.started_at ?? summary.last_seen_at,
    tools: detail?.analysis.toolUsage.slice(0, 4) ?? [],
    recent: requests.slice(-5).reverse(),
  };
}

export function renderTop(
  snapshot: TopSnapshot | null,
  now: number = Date.now(),
): string {
  if (snapshot === null) {
    return [
      "aap top — nothing captured yet",
      "",
      "  Point an agent at the proxy (aap route --write) and use it normally;",
      "  this view updates while the session runs.",
      "",
    ].join("\n");
  }

  const cacheShare =
    snapshot.inputTokens > 0
      ? Math.round((snapshot.cachedInputTokens / snapshot.inputTokens) * 100)
      : 0;
  const age = snapshot.lastActivity
    ? humanAge(now - new Date(snapshot.lastActivity).getTime())
    : "—";
  const live = age === "now" ? "● live" : `○ ${age}`;
  const tools =
    snapshot.tools.length > 0
      ? snapshot.tools.map((tool) => `${tool.name} ×${tool.count}`).join(" · ")
      : "—";

  const lines: string[] = [];
  lines.push(
    `aap top — ${snapshot.client ?? "unknown client"}${snapshot.provider ? `/${snapshot.provider}` : ""} · ${snapshot.sessionId.length <= 24 ? snapshot.sessionId : `${snapshot.sessionId.slice(0, 23)}…`}`,
  );
  lines.push(`  ${snapshot.title ?? "(untitled session)"}`);
  lines.push("");
  lines.push(`  requests  ${pad(formatInt(snapshot.requests), 8)}${live}`);
  lines.push(
    `  tokens    ${pad(formatInt(snapshot.inputTokens), 8)} in${pad(formatInt(snapshot.outputTokens), 8, true)} out   ${cacheShare}% cached`,
  );
  lines.push(`  cost      ${formatUsd(snapshot.cost)}`);
  lines.push(`  tools     ${tools}`);
  lines.push("");
  lines.push("  Recent requests");
  if (snapshot.recent.length === 0) {
    lines.push("    (none parsed yet)");
  }
  for (const request of snapshot.recent) {
    const input =
      (request.input_tokens ?? 0) + (request.cached_input_tokens ?? 0);
    lines.push(
      `    ${(request.started_at ?? "").slice(11, 19) || "--:--:--"}  ` +
        `${pad(request.kind ?? "—", 12)}` +
        `${pad(request.model ?? "—", 22)}` +
        `${pad(formatInt(input), 10, true)} in  ` +
        `${pad(formatInt(request.cached_input_tokens), 8, true)} cached` +
        `${pad(formatInt(request.output_tokens), 8, true)} out  ` +
        `${pad(formatUsd(request.cost ?? 0), 9, true)}  ` +
        `${pad(formatLatency(request.latency_ms), 7, true)}  ` +
        `${request.status ?? "—"}`,
    );
  }
  lines.push("");
  lines.push("  Ctrl-C to exit · aap sessions · aap health");
  return `${lines.join("\n")}\n`;
}

export function top(args: string[]): void {
  const options = parseTopArgs(args);
  const config = loadConfig();
  const store = openStore(config.storage.dir);

  const snapshot = () => buildSnapshot(store, options.sessionId);

  if (options.json) {
    console.log(JSON.stringify(snapshot(), null, 2));
    store.close();
    return;
  }

  const draw = (): void => {
    if (process.stdout.isTTY) process.stdout.write("\u001b[2J\u001b[H");
    process.stdout.write(renderTop(snapshot(), Date.now()));
  };

  if (options.once || !process.stdout.isTTY) {
    draw();
    store.close();
    return;
  }

  draw();
  const timer = setInterval(draw, options.intervalMs);
  const stop = (): void => {
    clearInterval(timer);
    store.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
