import { loadConfig } from "../config/index.js";
import { parseComparisonDimension } from "../compare/dimensions.js";
import {
  collectSummaries,
  summarize,
  type SessionSummary,
} from "../compare/sessions.js";
import {
  openStore,
  type ComparisonDimension,
  type ComparisonGroup,
} from "../store/index.js";

export { collectSummaries, summarize };
export type { SessionSummary };

function num(value: number): string {
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function columnLabel(s: SessionSummary): string {
  const parts: string[] = [];
  const run = s.meta?.run;
  const task = s.meta?.task;
  if (run) parts.push(run);
  if (task) parts.push(task);
  if (parts.length > 0) return parts.join("/");
  return s.id.slice(0, 12);
}

function delta(a: number, b: number): string {
  if (a === 0) return "";
  const pct = ((b - a) / a) * 100;
  if (Math.abs(pct) < 0.5) return "=";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(0)}%`;
}

function pad(s: string, w: number, right = false): string {
  if (right) return s.padStart(w);
  return s.padEnd(w);
}

type MetricRow = [
  string,
  (s: SessionSummary) => number,
  (s: SessionSummary) => string,
];

function cacheRate(s: SessionSummary): string {
  const total = s.totalInputTokens;
  if (total === 0) return "—";
  const pct = (s.cachedInputTokens / total) * 100;
  return `${pct.toFixed(0)}%`;
}

function totalInput(s: SessionSummary): number {
  return s.totalInputTokens;
}

const METRICS: MetricRow[] = [
  ["Requests", (s) => s.requests, (s) => num(s.requests)],
  ["Total input", totalInput, (s) => num(totalInput(s))],
  ["  ↳ cached", (s) => s.cachedInputTokens, (s) => num(s.cachedInputTokens)],
  ["  ↳ uncached", (s) => s.inputTokens, (s) => num(s.inputTokens)],
  [
    "Cache hit rate",
    (s) => s.cachedInputTokens / Math.max(1, totalInput(s)),
    cacheRate,
  ],
  ["Output tokens", (s) => s.outputTokens, (s) => num(s.outputTokens)],
  ["Cost", (s) => s.cost, (s) => (s.cost ? `$${s.cost.toFixed(4)}` : "$0")],
  ["Tool calls", (s) => s.toolCalls, (s) => num(s.toolCalls)],
  ["Distinct tools", (s) => s.distinctTools, (s) => num(s.distinctTools)],
  ["Result tokens", (s) => s.resultTokens, (s) => `~${num(s.resultTokens)}`],
  ["Tool-def resent", (s) => s.toolsTokens, (s) => `~${num(s.toolsTokens)}`],
  ["Wall time", (s) => s.wallMs, (s) => `${(s.wallMs / 1000).toFixed(1)}s`],
];

function renderTable(
  title: string,
  colNames: string[],
  rows: Array<{ label: string; cells: string[]; delta?: string }>,
): string {
  const labelW = Math.max(14, ...rows.map((r) => r.label.length));
  const colW = colNames.map((name, i) =>
    Math.max(name.length, ...rows.map((r) => (r.cells[i] ?? "").length)),
  );
  const deltaW = Math.max(5, ...rows.map((r) => (r.delta ?? "").length));

  const lines: string[] = [];
  lines.push(`  ${title}`);

  // Header
  const header =
    "  " +
    pad("", labelW) +
    "  " +
    colNames.map((n, i) => pad(n, colW[i] ?? n.length, true)).join("  ") +
    (rows.some((r) => r.delta) ? "  " + pad("Δ", deltaW, true) : "");
  lines.push(header);
  lines.push("  " + "─".repeat(header.length - 2));

  for (const row of rows) {
    let line =
      "  " +
      pad(row.label, labelW) +
      "  " +
      row.cells.map((c, i) => pad(c, colW[i] ?? c.length, true)).join("  ");
    if (row.delta) line += "  " + pad(row.delta, deltaW, true);
    lines.push(line);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderComparison(summaries: SessionSummary[]): string {
  const runs = [
    ...new Set(summaries.map((s) => s.meta?.run).filter(Boolean)),
  ] as string[];
  const tasks = [
    ...new Set(summaries.map((s) => s.meta?.task).filter(Boolean)),
  ] as string[];

  if (runs.length === 2 && tasks.length > 1) {
    return renderGroupedComparison(summaries, runs, tasks);
  }

  const colNames = summaries.map(columnLabel);
  const rows = METRICS.map(([label, getNum, getFmt]) => ({
    label,
    cells: summaries.map(getFmt),
    delta:
      summaries.length === 2
        ? delta(getNum(summaries[0]!), getNum(summaries[1]!))
        : undefined,
  }));

  // Append fixture / edge test-result rows when tagged by the benchmark harness.
  const hasFixture = summaries.some((s) => s.meta?.fixture);
  const hasEdge = summaries.some((s) => s.meta?.edge);
  if (hasFixture) {
    rows.push({
      label: "Fixture tests",
      cells: summaries.map((s) => s.meta?.fixture ?? "—"),
      delta: undefined,
    });
  }
  if (hasEdge) {
    rows.push({
      label: "Edge tests",
      cells: summaries.map((s) => s.meta?.edge ?? "—"),
      delta: undefined,
    });
  }

  return "\n" + renderTable("Session comparison", colNames, rows);
}

function renderGroupedComparison(
  summaries: SessionSummary[],
  runs: string[],
  tasks: string[],
): string {
  const sections: string[] = [];
  sections.push("");
  sections.push(`  ╭─ ${runs[0]} vs ${runs[1]} ─╮`);
  sections.push("");

  for (const task of tasks) {
    const cols = runs.map((r) =>
      summaries.find((s) => s.meta?.task === task && s.meta?.run === r),
    );
    if (cols.every((c) => !c)) continue;

    const rows = METRICS.map(([label, getNum, getFmt]) => ({
      label,
      cells: cols.map((c) => (c ? getFmt(c) : "—")),
      delta: cols[0] && cols[1] ? delta(getNum(cols[0]), getNum(cols[1])) : "",
    }));

    // Append fixture / edge test-result rows per task.
    const hasFixture = cols.some((c) => c?.meta?.fixture);
    const hasEdge = cols.some((c) => c?.meta?.edge);
    if (hasFixture) {
      rows.push({
        label: "Fixture tests",
        cells: cols.map((c) => c?.meta?.fixture ?? "—"),
        delta: "",
      });
    }
    if (hasEdge) {
      rows.push({
        label: "Edge tests",
        cells: cols.map((c) => c?.meta?.edge ?? "—"),
        delta: "",
      });
    }

    sections.push(renderTable(`[${task}]`, runs, rows));
  }

  // Totals
  const totals = runs.map((r) => {
    const group = summaries.filter((s) => s.meta?.run === r);
    return {
      requests: group.reduce((a, s) => a + s.requests, 0),
      inputTokens: group.reduce((a, s) => a + s.inputTokens, 0),
      totalInputTokens: group.reduce((a, s) => a + s.totalInputTokens, 0),
      cachedInputTokens: group.reduce((a, s) => a + s.cachedInputTokens, 0),
      outputTokens: group.reduce((a, s) => a + s.outputTokens, 0),
      cost: group.reduce((a, s) => a + s.cost, 0),
      toolCalls: group.reduce((a, s) => a + s.toolCalls, 0),
      wallMs: group.reduce((a, s) => a + s.wallMs, 0),
    };
  });

  const t0 = totals[0]!;
  const t1 = totals[1]!;
  const totalCacheRate = (t: typeof t0) => {
    const total = t.totalInputTokens;
    return total > 0
      ? `${((t.cachedInputTokens / total) * 100).toFixed(0)}%`
      : "—";
  };
  const totalRows = [
    {
      label: "Requests",
      cells: totals.map((t) => num(t.requests)),
      delta: delta(t0.requests, t1.requests),
    },
    {
      label: "Total input",
      cells: totals.map((t) => num(t.totalInputTokens)),
      delta: delta(t0.totalInputTokens, t1.totalInputTokens),
    },
    {
      label: "  ↳ cached",
      cells: totals.map((t) => num(t.cachedInputTokens)),
      delta: delta(t0.cachedInputTokens, t1.cachedInputTokens),
    },
    {
      label: "  ↳ uncached",
      cells: totals.map((t) => num(t.inputTokens)),
      delta: delta(t0.inputTokens, t1.inputTokens),
    },
    { label: "Cache hit rate", cells: totals.map(totalCacheRate), delta: "" },
    {
      label: "Output tokens",
      cells: totals.map((t) => num(t.outputTokens)),
      delta: delta(t0.outputTokens, t1.outputTokens),
    },
    {
      label: "Cost",
      cells: totals.map((t) => `$${t.cost.toFixed(4)}`),
      delta: delta(t0.cost, t1.cost),
    },
    {
      label: "Tool calls",
      cells: totals.map((t) => num(t.toolCalls)),
      delta: delta(t0.toolCalls, t1.toolCalls),
    },
    {
      label: "Wall time",
      cells: totals.map((t) => `${(t.wallMs / 1000).toFixed(1)}s`),
      delta: delta(t0.wallMs, t1.wallMs),
    },
  ];
  sections.push(renderTable("TOTAL", runs, totalRows));

  return sections.join("\n");
}

function pct(part: number, total: number): string {
  return total > 0 ? `${((part / total) * 100).toFixed(0)}%` : "—";
}

function money(value: number): string {
  return `$${value.toFixed(4)}`;
}

/** Side-by-side aggregate table for `aap compare --by <dimension>`. */
export function renderGroupedBy(
  groups: ComparisonGroup[],
  dimension: ComparisonDimension,
): string {
  if (groups.length === 0) {
    return "\n  No requests matched. Run `aap serve` or widen the filters.\n";
  }
  const shown = groups.slice(0, 20);
  const headers = [
    "Group",
    "Sessions",
    "Reqs",
    "Cost",
    "$/req",
    "Tok/req",
    "Cache",
    "Tools",
    "Result tok",
    "Errors",
    "Latency",
  ];

  const rows = shown.map((g) => {
    const totalIn = g.inputTokens + g.cachedInputTokens;
    return [
      g.label,
      num(g.sessions),
      num(g.requests),
      money(g.cost),
      g.requests > 0 ? money(g.cost / g.requests) : "—",
      g.requests > 0
        ? num(Math.round((totalIn + g.outputTokens) / g.requests))
        : "—",
      pct(g.cachedInputTokens, totalIn),
      num(g.toolCalls),
      `~${num(g.resultTokens)}`,
      g.requests > 0 ? `${g.errors} (${pct(g.errors, g.requests)})` : "—",
      g.avgLatencyMs === null ? "—" : `${(g.avgLatencyMs / 1000).toFixed(2)}s`,
    ];
  });

  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const lines: string[] = [];
  lines.push(`  Comparison by ${dimension}`);
  lines.push(
    "  " +
      headers
        .map((header, i) =>
          i === 0
            ? pad(header, widths[i] ?? header.length)
            : pad(header, widths[i] ?? header.length, true),
        )
        .join("  "),
  );
  lines.push("  " + "─".repeat(widths.reduce((a, w) => a + w + 2, -2)));
  for (const row of rows) {
    lines.push(
      "  " +
        row
          .map((cell, i) =>
            i === 0
              ? pad(cell, widths[i] ?? cell.length)
              : pad(cell, widths[i] ?? cell.length, true),
          )
          .join("  "),
    );
  }
  lines.push("");

  if (groups.length > shown.length) {
    lines.push(
      `  … ${groups.length - shown.length} more group(s) omitted; use --json for all.`,
      "",
    );
  }
  const modelLines = shown
    .filter((g) => g.models.length > 0 && g.models.join(",") !== g.label)
    .map((g) => `    ${g.label}: ${g.models.join(", ")}`);
  if (modelLines.length > 0) {
    lines.push("  Models per group:", ...modelLines, "");
  }
  lines.push(
    "  Tip: cost/req and tok/req are the fair comparisons when session lengths differ.",
  );
  lines.push("");
  return "\n" + lines.join("\n");
}

export function compareSessions(args: string[]): void {
  const json = args.includes("--json");
  const ids: string[] = [];
  let task: string | undefined;
  let by: ComparisonDimension | undefined;
  let sinceDays: number | undefined;
  let project: string | undefined;
  const runs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--task") {
      task = args[i + 1];
      i++;
      continue;
    }
    if (arg === "--run") {
      const v = args[i + 1];
      if (v) runs.push(v);
      i++;
      continue;
    }
    if (arg === "--by") {
      const v = args[i + 1];
      if (v) {
        try {
          by = parseComparisonDimension(v);
        } catch (err) {
          console.error((err as Error).message);
          process.exitCode = 1;
          return;
        }
      }
      i++;
      continue;
    }
    if (arg === "--since") {
      const v = Number(args[i + 1]);
      if (Number.isFinite(v) && v > 0) sinceDays = v;
      i++;
      continue;
    }
    if (arg === "--project") {
      project = args[i + 1];
      i++;
      continue;
    }
    if (!arg.startsWith("--")) ids.push(arg);
  }

  const config = loadConfig();
  const store = openStore(config.storage.dir);
  try {
    if (by) {
      const since = sinceDays
        ? new Date(Date.now() - sinceDays * 86_400_000).toISOString()
        : undefined;
      const groups = store.groupedComparison(by, { since, project });
      if (json) {
        console.log(
          JSON.stringify(
            { by, since: since ?? null, project: project ?? null, groups },
            null,
            2,
          ),
        );
      } else {
        console.log(renderGroupedBy(groups, by));
      }
      return;
    }
    if (task) ids.push(...store.sessionIdsByMeta("task", task));
    if (runs.length > 0) {
      const runIds = new Set(
        runs.flatMap((r) => store.sessionIdsByMeta("run", r)),
      );
      if (ids.length > 0) {
        ids.splice(0, ids.length, ...ids.filter((id) => runIds.has(id)));
      } else {
        ids.push(...runIds);
      }
    }
    if (ids.length === 0) {
      console.error(
        "Usage: aap compare <session-id> [...] | --task <name> [--run <tag> ...]\n" +
          "       aap compare --by model|client|provider|project|harness|kind|meta.<tag> [--since <days>] [--project <substr>] [--json]",
      );
      process.exitCode = 1;
      return;
    }
    const { summaries, missing } = collectSummaries(store, ids);
    for (const id of missing) console.error(`Session "${id}" not found`);
    if (summaries.length === 0) {
      process.exitCode = 1;
      return;
    }
    if (json) {
      console.log(JSON.stringify(summaries, null, 2));
    } else {
      console.log(renderComparison(summaries));
    }
  } finally {
    store.close();
  }
}
