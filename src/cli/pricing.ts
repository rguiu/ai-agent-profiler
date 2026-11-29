import { loadConfig } from "../config/index.js";
import {
  BUILTIN_PRICING_AS_OF,
  BUILTIN_PRICING_RULES,
  normalizeModelId,
  resolveBuiltinPricing,
} from "../pricing/index.js";
import { openStore } from "../store/index.js";

function fmt(value: number | undefined): string {
  return value === undefined ? "—" : value.toFixed(value < 0.01 ? 4 : 2);
}

function printUsage(): void {
  console.log(`aap pricing — inspect the cost model

Usage:
  aap pricing list [--json]       Bundled catalogue + configured overrides
  aap pricing check [--json]      Per-model cost coverage from captured data
  aap pricing suggest <model>     Show the rates a model resolves to
`);
}

export function pricing(args: string[]): void {
  const sub = args[0] ?? "list";
  const json = args.includes("--json");

  if (sub === "help" || sub === "--help" || sub === "-h") {
    printUsage();
    return;
  }

  if (sub === "suggest") {
    const model = args[1];
    if (!model) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    const builtin = resolveBuiltinPricing(model);
    if (json) {
      console.log(
        JSON.stringify(
          {
            model,
            normalized: normalizeModelId(model),
            bundled: builtin ?? null,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(`model:      ${model}`);
    console.log(`normalized: ${normalizeModelId(model)}`);
    if (builtin) {
      console.log(
        `bundled:    in ${fmt(builtin.inputPerMTok)} / out ${fmt(builtin.outputPerMTok)}` +
          ` / cache-read ${fmt(builtin.cacheInputPerMTok)}` +
          ` / cache-write ${fmt(builtin.cacheWritePerMTok)}  (USD per 1M tokens)`,
      );
    } else {
      console.log(
        "bundled:    no match — add a [pricing.<model>] block to your config.",
      );
    }
    return;
  }

  const config = loadConfig();

  if (sub === "check") {
    const store = openStore(config.storage.dir);
    try {
      const rows = store.modelCostStatus();
      if (json) {
        console.log(
          JSON.stringify(
            {
              builtin: config.cost.builtin,
              builtinAsOf: BUILTIN_PRICING_AS_OF,
              configured: config.pricing,
              models: rows,
            },
            null,
            2,
          ),
        );
        return;
      }
      if (rows.length === 0) {
        console.log(
          "No parsed requests yet. Run `aap serve` or `aap parse` first.",
        );
        return;
      }
      console.log(
        "model".padEnd(42) +
          "requests".padStart(9) +
          "unpriced".padStart(10) +
          "cost".padStart(12),
      );
      for (const row of rows) {
        console.log(
          row.model.padEnd(42) +
            String(row.requests).padStart(9) +
            String(row.unpriced).padStart(10) +
            `$${row.cost.toFixed(4)}`.padStart(12),
        );
      }
      const missing = rows.filter(
        (row) => row.model !== "(unknown)" && row.unpriced > 0,
      );
      const unknown = rows.find(
        (row) => row.model === "(unknown)" && row.unpriced > 0,
      );
      if (missing.length > 0) {
        console.log("");
        console.log(
          `${missing.length} model(s) have unpriced requests. Options:`,
        );
        console.log(
          "  - set [cost] builtin = true (default) to use the bundled catalogue;",
        );
        console.log(
          '  - add an explicit [pricing."<model>"] block, then run `aap parse --all`.',
        );
      }
      if (unknown) {
        console.log("");
        console.log(
          `${unknown.unpriced} request(s) have no model id and cannot be priced`,
        );
        console.log(
          "  (usually aborted/error responses, or a trace the parser could not read).",
        );
      }
      if (missing.length === 0 && !unknown) {
        console.log("");
        console.log("All parsed requests have a cost estimate.");
      }
      return;
    } finally {
      store.close();
    }
  }

  if (sub !== "list") {
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (json) {
    console.log(
      JSON.stringify(
        {
          asOf: BUILTIN_PRICING_AS_OF,
          builtinEnabled: config.cost.builtin,
          bundled: BUILTIN_PRICING_RULES.map((rule) => ({
            label: rule.label,
            match: rule.match.source,
            rates: rule.rates,
          })),
          configured: config.pricing,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `Bundled pricing — estimates, USD per 1M tokens (reviewed ${BUILTIN_PRICING_AS_OF})`,
  );
  console.log(
    `Fallback is ${config.cost.builtin ? "enabled" : "disabled"} ([cost] builtin); explicit [pricing] entries always win.\n`,
  );
  for (const rule of BUILTIN_PRICING_RULES) {
    console.log(
      `  ${rule.label.padEnd(40)} in ${fmt(rule.rates.inputPerMTok).padStart(7)}` +
        `  out ${fmt(rule.rates.outputPerMTok).padStart(7)}` +
        `  cache-read ${fmt(rule.rates.cacheInputPerMTok).padStart(7)}` +
        `  cache-write ${fmt(rule.rates.cacheWritePerMTok).padStart(7)}`,
    );
  }

  const configured = Object.entries(config.pricing);
  if (configured.length > 0) {
    console.log(`\nConfigured overrides (${configured.length}):`);
    for (const [model, rates] of configured) {
      console.log(
        `  ${model.padEnd(40)} in ${fmt(rates.inputPerMTok).padStart(7)}` +
          `  out ${fmt(rates.outputPerMTok).padStart(7)}` +
          `  cache-read ${fmt(rates.cacheInputPerMTok).padStart(7)}` +
          `  cache-write ${fmt(rates.cacheWritePerMTok).padStart(7)}`,
      );
    }
  }
}
