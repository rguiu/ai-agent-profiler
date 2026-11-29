import type { ModelPricing } from "../config/index.js";

/**
 * Bundled fallback pricing.
 *
 * Why this exists: providers do not return a dollar cost on the inference
 * response (Anthropic never does; DeepSeek/OpenAI report tokens only). Without
 * a `[pricing]` entry the profiler stored `cost = NULL`, so a session looked
 * free even though it burned tokens. This catalogue gives every known model a
 * sensible estimate out of the box.
 *
 * Precedence (highest first):
 *   1. a cost reported by the provider on the response (`usage.cost`, …)
 *   2. an explicit `[pricing."<model>"]` entry in the user's config
 *   3. this bundled catalogue
 *
 * The catalogue is data, not logic, and is overridable. Treat the numbers as
 * estimates: providers change prices and some (DeepSeek) have peak/off-peak
 * rates. The values below use the conservative/peak rate where a provider has
 * time-of-day pricing, matching the note in `config.example.toml`.
 *
 * Last reviewed: 2026-11-29.
 */
export const BUILTIN_PRICING_AS_OF = "2026-11-29";

export interface BuiltinPricingRule {
  /** Tested against a normalised model id (lowercase, no vendor prefix). */
  match: RegExp;
  rates: ModelPricing;
  /** Human-readable family label, used by `aap pricing list`. */
  label: string;
}

/**
 * Order matters: the first match wins, so put specific families before broad
 * fallbacks. Rates are USD per million tokens.
 */
export const BUILTIN_PRICING_RULES: readonly BuiltinPricingRule[] = [
  // Anthropic — current 4.x / 5.x families.
  {
    match: /^claude-opus-4-[01](?:\b|-)/,
    rates: {
      inputPerMTok: 15,
      outputPerMTok: 75,
      cacheInputPerMTok: 1.5,
      cacheWritePerMTok: 18.75,
    },
    label: "anthropic Claude Opus 4.0/4.1",
  },
  {
    match: /^claude-opus-4-[5-9](?:\b|-)/,
    rates: {
      inputPerMTok: 5,
      outputPerMTok: 25,
      cacheInputPerMTok: 0.5,
      cacheWritePerMTok: 6.25,
    },
    label: "anthropic Claude Opus 4.5+",
  },
  {
    match: /^claude-opus/,
    rates: {
      inputPerMTok: 15,
      outputPerMTok: 75,
      cacheInputPerMTok: 1.5,
      cacheWritePerMTok: 18.75,
    },
    label: "anthropic Claude Opus 3",
  },
  {
    match: /^claude-sonnet-(?:4|5)/,
    rates: {
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheInputPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    },
    label: "anthropic Claude Sonnet 4.x/5.x",
  },
  {
    match: /^claude-3[.-]?[57]-sonnet/,
    rates: {
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheInputPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    },
    label: "anthropic Claude 3.5/3.7 Sonnet",
  },
  {
    match: /^claude-sonnet/,
    rates: {
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheInputPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    },
    label: "anthropic Claude Sonnet",
  },
  {
    match: /^claude-haiku-4/,
    rates: {
      inputPerMTok: 1,
      outputPerMTok: 5,
      cacheInputPerMTok: 0.1,
      cacheWritePerMTok: 1.25,
    },
    label: "anthropic Claude Haiku 4.x",
  },
  {
    match: /^claude-3[.-]?5-haiku/,
    rates: {
      inputPerMTok: 0.8,
      outputPerMTok: 4,
      cacheInputPerMTok: 0.08,
      cacheWritePerMTok: 1,
    },
    label: "anthropic Claude 3.5 Haiku",
  },
  {
    match: /^claude-3-haiku/,
    rates: {
      inputPerMTok: 0.25,
      outputPerMTok: 1.25,
      cacheInputPerMTok: 0.03,
      cacheWritePerMTok: 0.3,
    },
    label: "anthropic Claude 3 Haiku",
  },
  {
    match: /^claude-haiku/,
    rates: {
      inputPerMTok: 1,
      outputPerMTok: 5,
      cacheInputPerMTok: 0.1,
      cacheWritePerMTok: 1.25,
    },
    label: "anthropic Claude Haiku",
  },

  // DeepSeek — peak rates, conservative default. Also covers Ollama Cloud's
  // deepseek-v4.1-flash ids after normalisation.
  {
    match: /^deepseek-(?:v4(?:[.-]1)?-)?pro/,
    rates: {
      inputPerMTok: 1.32,
      outputPerMTok: 3.96,
      cacheInputPerMTok: 0.044,
    },
    label: "deepseek v4-pro (peak)",
  },
  {
    match: /^deepseek-(?:v4(?:[.-]1)?-)?flash/,
    rates: {
      inputPerMTok: 0.3,
      outputPerMTok: 1.2,
      cacheInputPerMTok: 0.006,
    },
    label: "deepseek v4-flash / v4.1-flash (peak)",
  },
  {
    match: /^deepseek-(?:chat|reasoner)/,
    rates: {
      inputPerMTok: 0.27,
      outputPerMTok: 1.1,
      cacheInputPerMTok: 0.027,
    },
    label: "deepseek chat/reasoner (legacy)",
  },

  // OpenAI — common models only; unknown ids stay unpriced on purpose.
  {
    match: /^gpt-4o-mini/,
    rates: {
      inputPerMTok: 0.15,
      outputPerMTok: 0.6,
      cacheInputPerMTok: 0.075,
    },
    label: "openai gpt-4o-mini",
  },
  {
    match: /^gpt-4o/,
    rates: {
      inputPerMTok: 2.5,
      outputPerMTok: 10,
      cacheInputPerMTok: 1.25,
    },
    label: "openai gpt-4o",
  },
  {
    match: /^gpt-4[.-]1-mini/,
    rates: {
      inputPerMTok: 0.4,
      outputPerMTok: 1.6,
      cacheInputPerMTok: 0.1,
    },
    label: "openai gpt-4.1-mini",
  },
  {
    match: /^gpt-4[.-]1/,
    rates: {
      inputPerMTok: 2,
      outputPerMTok: 8,
      cacheInputPerMTok: 0.5,
    },
    label: "openai gpt-4.1",
  },
  {
    match: /^o[34]-mini/,
    rates: {
      inputPerMTok: 1.1,
      outputPerMTok: 4.4,
      cacheInputPerMTok: 0.275,
    },
    label: "openai o3/o4-mini",
  },
];

/**
 * Normalise a model id to the form the catalogue matches against.
 *
 * Handles the shapes the profiler actually sees:
 *   eu.anthropic.claude-sonnet-4-20250514-v1:0  (Bedrock)
 *   anthropic/claude-sonnet-4                   (OpenRouter-style)
 *   claude-sonnet-4-20250514                    (Anthropic direct)
 *   deepseek-v4.1-flash:1017                    (Ollama Cloud snapshot)
 */
export function normalizeModelId(model: string): string {
  let normalized = model.trim().toLowerCase();
  // Bedrock prefix: eu.anthropic.<model>, us.anthropic.<model>
  normalized = normalized.replace(/^(?:[a-z]{2}\.)?anthropic\./, "");
  // Vendor prefix: anthropic/claude-…, openai/gpt-…, deepseek/deepseek-…
  const slash = normalized.lastIndexOf("/");
  if (slash !== -1) normalized = normalized.slice(slash + 1);
  // OpenRouter-style :free / :nitro suffix, and Ollama snapshot suffixes.
  normalized = normalized.replace(/:[a-z0-9._-]+$/, "");
  // Bedrock version suffix -v1:0 (the colon may already be gone).
  normalized = normalized.replace(/-v\d+(?::\d+)?$/, "");
  // Dated snapshot suffix, e.g. -20250514.
  normalized = normalized.replace(/-\d{8}$/, "");
  // OpenRouter @preset suffix.
  normalized = normalized.replace(/@.*$/, "");
  return normalized;
}

export function resolveBuiltinPricing(model: string): ModelPricing | undefined {
  const normalized = normalizeModelId(model);
  for (const rule of BUILTIN_PRICING_RULES) {
    if (rule.match.test(normalized)) return rule.rates;
  }
  return undefined;
}

export function resolveConfiguredPricing(
  model: string,
  pricing: Record<string, ModelPricing>,
): ModelPricing | undefined {
  const exact = pricing[model];
  if (exact) return exact;
  const normalized = normalizeModelId(model);
  for (const [key, rates] of Object.entries(pricing)) {
    if (normalizeModelId(key) === normalized) return rates;
  }
  return undefined;
}

function costFromRates(
  rates: ModelPricing,
  inputTokens: number | null,
  outputTokens: number | null,
  cachedInputTokens?: number | null,
  cacheCreationTokens?: number | null,
): number {
  // Disjoint token buckets (no overlap): fresh input billed at full rate,
  // cache reads at the read rate, cache writes at the write rate.
  const fresh = Math.max(0, inputTokens ?? 0);
  const read = cachedInputTokens ?? 0;
  const creation = cacheCreationTokens ?? 0;
  const readRate = rates.cacheInputPerMTok ?? rates.inputPerMTok;
  const writeRate = rates.cacheWritePerMTok ?? rates.inputPerMTok;
  return (
    (fresh / 1_000_000) * rates.inputPerMTok +
    (read / 1_000_000) * readRate +
    (creation / 1_000_000) * writeRate +
    ((outputTokens ?? 0) / 1_000_000) * rates.outputPerMTok
  );
}

/**
 * Config-only cost calculation. Kept as the historical entry point so existing
 * callers/tests keep their exact semantics (no bundled fallback).
 */
export function computeCost(
  model: string | null,
  inputTokens: number | null,
  outputTokens: number | null,
  pricing: Record<string, ModelPricing>,
  cachedInputTokens?: number | null,
  cacheCreationTokens?: number | null,
): number | null {
  if (!model) return null;
  const rates = resolveConfiguredPricing(model, pricing);
  if (!rates) return null;
  return costFromRates(
    rates,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
  );
}

export type CostSource = "provider" | "config" | "builtin";
export type { ModelPricing };

export interface CostResolution {
  cost: number | null;
  source: CostSource | null;
}

/**
 * Resolve a request's cost with the documented precedence:
 * provider-reported → explicit config → bundled catalogue.
 */
export function resolveCost(
  model: string | null,
  inputTokens: number | null,
  outputTokens: number | null,
  pricing: Record<string, ModelPricing>,
  opts: {
    cachedInputTokens?: number | null;
    cacheCreationTokens?: number | null;
    providerCost?: number | null;
    /** Set false to disable the bundled fallback ([cost] builtin = false). */
    builtin?: boolean;
  } = {},
): CostResolution {
  if (
    opts.providerCost !== undefined &&
    opts.providerCost !== null &&
    Number.isFinite(opts.providerCost) &&
    opts.providerCost >= 0
  ) {
    return { cost: opts.providerCost, source: "provider" };
  }
  if (!model) return { cost: null, source: null };

  const configured = resolveConfiguredPricing(model, pricing);
  if (configured) {
    return {
      cost: costFromRates(
        configured,
        inputTokens,
        outputTokens,
        opts.cachedInputTokens,
        opts.cacheCreationTokens,
      ),
      source: "config",
    };
  }

  if (opts.builtin !== false) {
    const bundled = resolveBuiltinPricing(model);
    if (bundled) {
      return {
        cost: costFromRates(
          bundled,
          inputTokens,
          outputTokens,
          opts.cachedInputTokens,
          opts.cacheCreationTokens,
        ),
        source: "builtin",
      };
    }
  }

  return { cost: null, source: null };
}
