import { loadConfig } from "../config/index.js";
import { openStore } from "../store/index.js";

export interface StatuslineTotals {
  requests: number;
  tokens: number;
  cached: number;
  cost: number;
}

/** `128400` → `128k`, `1240000` → `1.2M`; status lines have no room. */
export function compactTokens(tokens: number): string {
  if (tokens < 1000) return `${Math.round(tokens)}`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function compactCost(cost: number): string {
  return cost >= 0.01 ? `$${cost.toFixed(2)}` : `$${cost.toFixed(4)}`;
}

/** One line, no colour, safe to embed in a shell prompt or agent status bar. */
export function renderStatusline(totals: StatuslineTotals): string {
  const cache =
    totals.tokens > 0
      ? `${Math.round((totals.cached / totals.tokens) * 100)}%`
      : "—";
  return `aap ${compactCost(totals.cost)} · ${compactTokens(totals.tokens)} tok · ${cache} cache`;
}

export function statusline(args: string[]): void {
  const config = loadConfig();
  const store = openStore(config.storage.dir);
  try {
    const totals = store.todayTotals();
    if (args.includes("--json")) {
      console.log(JSON.stringify(totals));
      return;
    }
    console.log(renderStatusline(totals));
  } finally {
    store.close();
  }
}
