import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { redactSecrets } from "../capture/redact.js";
import { loadConfig } from "../config/index.js";
import { recommend, type Recommendation } from "../recommend/index.js";
import { openStore, type SessionDetail } from "../store/index.js";

function formatInt(value: number | null | undefined): string {
  return Math.round(value ?? 0)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatUsd(value: number | null | undefined): string {
  return `$${(value ?? 0).toFixed(4)}`;
}

function formatPercent(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%";
}

function formatLatency(ms: number | null): string {
  if (ms === null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escape *and* redact: everything that came from a trace is untrusted. */
function text(value: unknown): string {
  return escapeHtml(redactSecrets(String(value ?? "")));
}

function shortTime(iso: string | null): string {
  return iso ? iso.slice(11, 19) : "—";
}

function bar(share: number, className: string, label: string): string {
  const width = share > 0 ? Math.max(2, Math.round(share * 100)) : 0;
  return `<span class="bar ${className}" style="width:${width}%" title="${escapeHtml(label)}"></span>`;
}

function growthBars(growth: SessionDetail["analysis"]["growth"]): string {
  const max = Math.max(1, ...growth.map((point) => point.input_tokens ?? 0));
  return growth
    .map((point) => {
      const tokens = point.input_tokens ?? 0;
      const height = Math.max(3, Math.round((tokens / max) * 100));
      const cached = point.cached_input_tokens ?? 0;
      const share = tokens > 0 ? Math.round((cached / tokens) * 100) : 0;
      return `<span class="spark" style="height:${height}%" title="${escapeHtml(
        `${shortTime(point.started_at)} · ${formatInt(tokens)} input (${share}% cached)`,
      )}"></span>`;
    })
    .join("");
}

function recommendationList(recommendations: Recommendation[]): string {
  if (recommendations.length === 0) {
    return `<p class="empty">No issues found in this session.</p>`;
  }
  return recommendations
    .map(
      (rec) => `<li class="rec rec-${escapeHtml(rec.severity)}">
        <div class="rec-head"><span class="tag">${escapeHtml(rec.severity)}</span> ${text(rec.title)}</div>
        <div class="rec-detail">${text(rec.detail)}</div>
      </li>`,
    )
    .join("");
}

function requestRows(detail: SessionDetail): string {
  return detail.requests
    .map((request, index) => {
      const failed = request.status !== null && request.status >= 400;
      return `<tr class="${failed ? "failed" : ""}">
        <td class="num">${index + 1}</td>
        <td class="mono">${text(shortTime(request.started_at))}</td>
        <td>${text(request.kind ?? "—")}</td>
        <td class="mono">${text(request.model ?? "—")}</td>
        <td class="num">${formatInt(request.input_tokens)}</td>
        <td class="num">${formatInt(request.cached_input_tokens)}</td>
        <td class="num">${formatInt(request.output_tokens)}</td>
        <td class="num">${formatUsd(request.cost)}</td>
        <td class="num">${formatLatency(request.latency_ms)}</td>
        <td class="num">${request.status === null ? "—" : request.status}</td>
        <td class="err">${request.error ? text(request.error) : ""}</td>
      </tr>`;
    })
    .join("");
}

function toolRows(detail: SessionDetail): string {
  if (detail.analysis.toolUsage.length === 0) {
    return `<tr><td colspan="4" class="empty">No tool calls recorded.</td></tr>`;
  }
  return detail.analysis.toolUsage
    .map(
      (tool) => `<tr>
        <td class="mono">${text(tool.name)}</td>
        <td class="num">${formatInt(tool.count)}</td>
        <td class="num">~${formatInt(tool.result_tokens)}</td>
        <td class="num">${formatInt(tool.error_count)}</td>
      </tr>`,
    )
    .join("");
}

const STYLE = `
:root{--bg:#0f1117;--panel:#171a23;--panel-2:#1e222d;--border:#2a2f3a;--text:#e6e8ee;--muted:#8b93a7;--accent:#6ea8fe;--good:#4ec9a5;--warn:#e2b341;--bad:#e06c75;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.wrap{max-width:1080px;margin:0 auto;padding:32px 24px 48px}
header h1{margin:0 0 4px;font-size:22px}
.sub{color:var(--muted);font-size:13px}
.sub code{font-family:var(--mono);color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:24px 0}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:14px 16px}
.card .label{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em}
.card .value{font-size:21px;margin-top:6px;font-variant-numeric:tabular-nums}
.card .hint{color:var(--muted);font-size:12px;margin-top:2px}
h2{font-size:15px;margin:28px 0 10px;color:var(--text)}
h2 .note{color:var(--muted);font-weight:400;font-size:12px;margin-left:8px}
.bars{display:flex;height:14px;border-radius:7px;overflow:hidden;background:var(--panel-2)}
.bar{display:block;height:100%}
.bar.cached{background:var(--good)}
.bar.fresh{background:var(--accent)}
.bar.output{background:var(--warn)}
.legend{display:flex;gap:18px;color:var(--muted);font-size:12px;margin-top:8px}
.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px}
.sparkline{display:flex;align-items:flex-end;gap:3px;height:72px;padding:8px;background:var(--panel);border:1px solid var(--border);border-radius:10px}
.spark{flex:1;min-width:6px;background:var(--accent);border-radius:3px 3px 0 0;opacity:.85}
ul.recs{list-style:none;padding:0;margin:0;display:grid;gap:10px}
.rec{background:var(--panel);border:1px solid var(--border);border-left:3px solid var(--muted);border-radius:8px;padding:12px 14px}
.rec-warn{border-left-color:var(--warn)}
.rec-high{border-left-color:var(--bad)}
.rec-info{border-left-color:var(--accent)}
.rec-head{font-weight:600}
.rec-detail{color:var(--muted);font-size:13px;margin-top:4px}
.tag{font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);border:1px solid var(--border);border-radius:4px;padding:1px 6px;margin-right:6px}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--border);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);font-size:13px}
th{color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.05em}
tr:last-child td{border-bottom:none}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
td.err{color:var(--bad);font-size:12px;max-width:220px}
.mono{font-family:var(--mono);font-size:12px}
tr.failed td{background:rgba(224,108,117,.08)}
.empty{color:var(--muted);padding:10px}
footer{color:var(--muted);font-size:12px;margin-top:32px;border-top:1px solid var(--border);padding-top:14px}
@media print{body{background:#fff;color:#111}.card,.rec,table,.sparkline{background:#fff;border-color:#ddd;box-shadow:none}th{color:#555}.sub,footer,.hint,.rec-detail,.legend{color:#555}a{color:#111}}
`;

export function renderReport(
  detail: SessionDetail,
  recommendations: Recommendation[],
  generatedAt: Date = new Date(),
): string {
  const { session, requests, analysis } = detail;
  const input = requests.reduce((sum, r) => sum + (r.input_tokens ?? 0), 0);
  const cached = requests.reduce(
    (sum, r) => sum + (r.cached_input_tokens ?? 0),
    0,
  );
  const output = requests.reduce((sum, r) => sum + (r.output_tokens ?? 0), 0);
  const cost = requests.reduce((sum, r) => sum + (r.cost ?? 0), 0);
  const tools = requests.reduce((sum, r) => sum + (r.tool_call_count ?? 0), 0);
  const fresh = Math.max(0, input - cached);
  const tokenTotal = Math.max(1, input + output);
  const first = requests[0]?.started_at ?? session.started_at;
  const last = requests[requests.length - 1]?.ended_at;
  const wall =
    first && last
      ? Math.max(0, new Date(last).getTime() - new Date(first).getTime())
      : null;

  const rawTitle =
    session.title?.trim() || `Session ${session.id.slice(0, 12)}`;
  const title = text(
    rawTitle.length > 140 ? `${rawTitle.slice(0, 139)}…` : rawTitle,
  );
  const meta = Object.entries(session.meta ?? {})
    .map(([key, value]) => `${text(key)}=${text(value)}`)
    .join(" · ");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — aap report</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
<header>
  <h1>${title}</h1>
  <div class="sub">
    <code>${text(session.id)}</code> · ${text(session.client ?? "unknown client")} · <code>${text(session.cwd ?? "unknown cwd")}</code>
    ${session.repo ? ` · ${text(session.repo)}` : ""}
    ${session.started_at ? ` · ${text(shortTime(session.started_at))}` : ""}
    ${meta ? ` · ${meta}` : ""}
  </div>
</header>

<div class="grid">
  <div class="card"><div class="label">Requests</div><div class="value">${formatInt(requests.length)}</div></div>
  <div class="card"><div class="label">Cost</div><div class="value">${formatUsd(cost)}</div><div class="hint">estimate from token pricing</div></div>
  <div class="card"><div class="label">Tokens</div><div class="value">${formatInt(input + output)}</div><div class="hint">${formatInt(input)} in · ${formatInt(output)} out</div></div>
  <div class="card"><div class="label">Cache hit</div><div class="value">${formatPercent(cached, input)}</div><div class="hint">${formatInt(cached)} cached tokens</div></div>
  <div class="card"><div class="label">Tool calls</div><div class="value">${formatInt(tools)}</div><div class="hint">${formatInt(analysis.toolUsage.length)} distinct</div></div>
  <div class="card"><div class="label">Wall time</div><div class="value">${wall === null ? "—" : formatLatency(wall)}</div></div>
</div>

<h2>Where the input went</h2>
<div class="bars">
  ${bar(cached / tokenTotal, "cached", `cached ${formatInt(cached)}`)}
  ${bar(fresh / tokenTotal, "fresh", `fresh input ${formatInt(fresh)}`)}
  ${bar(output / tokenTotal, "output", `output ${formatInt(output)}`)}
</div>
<div class="legend">
  <span><i style="background:var(--good)"></i>cached ${formatInt(cached)}</span>
  <span><i style="background:var(--accent)"></i>fresh ${formatInt(fresh)}</span>
  <span><i style="background:var(--warn)"></i>output ${formatInt(output)}</span>
  <span>static context re-sent: ~${formatInt(analysis.context.system_tokens_total)} system · ~${formatInt(analysis.context.tools_tokens_total)} tool defs</span>
</div>

${
  analysis.growth.length > 1
    ? `<h2>Context growth <span class="note">input tokens per request</span></h2>
<div class="sparkline">${growthBars(analysis.growth)}</div>`
    : ""
}

<h2>What to fix</h2>
<ul class="recs">${recommendationList(recommendations)}</ul>

<h2>Tool usage</h2>
<table>
  <thead><tr><th>Tool</th><th class="num">Calls</th><th class="num">Result tokens</th><th class="num">Errors</th></tr></thead>
  <tbody>${toolRows(detail)}</tbody>
</table>

<h2>Requests</h2>
<table>
  <thead><tr><th class="num">#</th><th>Time</th><th>Kind</th><th>Model</th><th class="num">In</th><th class="num">Cached</th><th class="num">Out</th><th class="num">Cost</th><th class="num">Latency</th><th class="num">Status</th><th>Error</th></tr></thead>
  <tbody>${requestRows(detail)}</tbody>
</table>

<footer>
  Generated by <strong>aap</strong> on ${text(generatedAt.toISOString())}. One file, no external requests.
  Request and response bodies are not embedded. Titles are derived from the first prompt,
  and paths, query strings and credentials are redacted.
</footer>
</div>
</body>
</html>
`;
}

function openInBrowser(file: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [file]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", file]]
        : ["xdg-open", [file]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    console.error(`Could not open a browser; the report is at ${file}`);
  }
}

export function reportSession(args: string[]): void {
  const json = args.includes("--json");
  const shouldOpen = args.includes("--open");
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const id = args.find((arg) => !arg.startsWith("--") && arg !== out);

  if (!id) {
    console.error(
      "Usage: aap report <session-id|prefix> [--out <file>] [--open] [--json]",
    );
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const store = openStore(config.storage.dir);
  try {
    const sessionId = store.resolveSessionId(id) ?? id;
    const detail = store.getSession(sessionId);
    if (!detail) {
      console.error(`Session "${id}" not found`);
      process.exitCode = 1;
      return;
    }
    const recommendations = recommend(detail);
    if (json) {
      console.log(JSON.stringify({ ...detail, recommendations }, null, 2));
      return;
    }

    const html = renderReport(detail, recommendations);
    const file = resolve(out ?? `aap-report-${sessionId.slice(0, 8)}.html`);
    writeFileSync(file, html);
    console.log(`report: ${file} (${formatInt(html.length)} bytes)`);
    if (shouldOpen) openInBrowser(file);
  } finally {
    store.close();
  }
}
