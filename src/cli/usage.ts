import { loadConfig } from "../config/index.js";
import { openStore } from "../store/index.js";

function num(value: number): string {
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function money(value: number): string {
  return `$${value.toFixed(4)}`;
}

function pad(value: string, width: number, right = false): string {
  return right ? value.padStart(width) : value.padEnd(width);
}

export function usage(args: string[]): void {
  const json = args.includes("--json");
  const daysIdx = args.findIndex((a) => a === "--days" || a === "-n");
  const parsedDays = daysIdx >= 0 ? Number(args[daysIdx + 1]) : 30;
  const days =
    Number.isFinite(parsedDays) && parsedDays > 0 ? Math.floor(parsedDays) : 30;

  const config = loadConfig();
  const store = openStore(config.storage.dir);
  try {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const trend = store.trend(days);
    const models = store.groupedComparison("model", { since });
    const projects = store.groupedComparison("project", { since });

    const totals = trend.reduce(
      (acc, row) => ({
        requests: acc.requests + row.requests,
        cost: acc.cost + row.cost,
        tokens: acc.tokens + row.total_tokens,
        cached: acc.cached + row.cached_tokens,
      }),
      { requests: 0, cost: 0, tokens: 0, cached: 0 },
    );

    if (json) {
      console.log(
        JSON.stringify(
          { days, since, totals, trend, models, projects },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`Usage — last ${days} day(s)`);
    console.log(
      `  ${num(totals.requests)} requests · ${money(totals.cost)} · ` +
        `${num(totals.tokens)} tokens (${Math.round(
          (totals.cached / Math.max(1, totals.tokens)) * 100,
        )}% cached)`,
    );

    if (trend.length === 0) {
      console.log("\n  No requests in this window.");
      return;
    }

    console.log("\nDaily");
    const dayHeader = ["date", "reqs", "tokens", "cache", "cost"];
    const dayRows = trend.map((row) => [
      row.date,
      num(row.requests),
      num(row.total_tokens),
      `${Math.round(row.cache_hit_rate * 100)}%`,
      money(row.cost),
    ]);
    const widths = dayHeader.map((h, i) =>
      Math.max(h.length, ...dayRows.map((r) => (r[i] ?? "").length)),
    );
    console.log(
      "  " + dayHeader.map((h, i) => pad(h, widths[i]!, i > 0)).join("  "),
    );
    for (const row of dayRows) {
      console.log(
        "  " + row.map((c, i) => pad(c, widths[i]!, i > 0)).join("  "),
      );
    }

    if (models.length > 0) {
      console.log("\nModels");
      for (const model of models) {
        const cache =
          model.inputTokens + model.cachedInputTokens > 0
            ? Math.round(
                (model.cachedInputTokens /
                  (model.inputTokens + model.cachedInputTokens)) *
                  100,
              )
            : 0;
        console.log(
          `  ${model.label.padEnd(28)} ${num(model.requests).padStart(6)} reqs  ` +
            `${money(model.cost).padStart(9)}  $${(
              model.cost / Math.max(1, model.requests)
            ).toFixed(4)}/req  ${cache}% cache`,
        );
      }
    }

    const costStatus = store.modelCostStatus({ since });
    const unpricedKnown = costStatus.filter(
      (m) => m.model !== "(unknown)" && m.unpriced > 0,
    );
    const unpricedUnknown = costStatus.filter(
      (m) => m.model === "(unknown)" && m.unpriced > 0,
    );
    if (unpricedKnown.length > 0) {
      const count = unpricedKnown.reduce((a, m) => a + m.unpriced, 0);
      console.log(
        `\n  ${count} request(s) on ${unpricedKnown.length} known model(s) have no cost estimate — run \`aap pricing check\`.`,
      );
    }
    if (unpricedUnknown.length > 0) {
      const count = unpricedUnknown.reduce((a, m) => a + m.unpriced, 0);
      console.log(
        `\n  ${count} request(s) have no model id and cannot be priced — run \`aap health\` to find the affected sessions.`,
      );
    }
  } finally {
    store.close();
  }
}
