import { describe, expect, it } from "vitest";
import {
  computeCost,
  normalizeModelId,
  resolveBuiltinPricing,
  resolveCost,
} from "./index.js";

describe("normalizeModelId", () => {
  it("strips Bedrock provider and version suffixes", () => {
    expect(normalizeModelId("eu.anthropic.claude-sonnet-4-20250514-v1:0")).toBe(
      "claude-sonnet-4",
    );
    expect(
      normalizeModelId("us.anthropic.claude-3-5-haiku-20241022-v1:0"),
    ).toBe("claude-3-5-haiku");
  });

  it("strips vendor prefixes and snapshot suffixes", () => {
    expect(normalizeModelId("anthropic/claude-opus-4-5")).toBe(
      "claude-opus-4-5",
    );
    expect(normalizeModelId("deepseek/deepseek-chat")).toBe("deepseek-chat");
    expect(normalizeModelId("deepseek-v4.1-flash:1017")).toBe(
      "deepseek-v4.1-flash",
    );
    expect(normalizeModelId("deepseek-v4-flash:free")).toBe(
      "deepseek-v4-flash",
    );
  });
});

describe("resolveBuiltinPricing", () => {
  it("prices Claude families without user config", () => {
    const sonnet = resolveBuiltinPricing("claude-sonnet-4-20250514");
    expect(sonnet?.inputPerMTok).toBe(3);
    expect(sonnet?.outputPerMTok).toBe(15);
    expect(sonnet?.cacheInputPerMTok).toBe(0.3);

    const haiku = resolveBuiltinPricing("claude-3-5-haiku-20241022");
    expect(haiku?.inputPerMTok).toBe(0.8);
    expect(haiku?.outputPerMTok).toBe(4);
  });

  it("resolves Bedrock model ids", () => {
    const rates = resolveBuiltinPricing(
      "eu.anthropic.claude-sonnet-4-20250514-v1:0",
    );
    expect(rates?.inputPerMTok).toBe(3);
  });

  it("distinguishes Opus 4.0 from 4.5+", () => {
    expect(resolveBuiltinPricing("claude-opus-4-20250514")?.inputPerMTok).toBe(
      15,
    );
    expect(resolveBuiltinPricing("claude-opus-4-1")?.inputPerMTok).toBe(15);
    expect(resolveBuiltinPricing("claude-opus-4-5")?.inputPerMTok).toBe(5);
    expect(resolveBuiltinPricing("claude-opus-4-8")?.inputPerMTok).toBe(5);
  });

  it("prices DeepSeek and Ollama Cloud DeepSeek ids", () => {
    expect(resolveBuiltinPricing("deepseek-chat")?.inputPerMTok).toBe(0.27);
    expect(
      resolveBuiltinPricing("deepseek-v4.1-flash:1017")?.inputPerMTok,
    ).toBe(0.3);
    expect(resolveBuiltinPricing("deepseek-v4-pro")?.inputPerMTok).toBe(1.32);
  });

  it("leaves unknown models unpriced", () => {
    expect(resolveBuiltinPricing("some-private-model")).toBeUndefined();
  });
});

describe("resolveCost", () => {
  const config = {
    "my-model": { inputPerMTok: 1, outputPerMTok: 2 },
  };

  it("prefers a provider-reported cost over every estimate", () => {
    const result = resolveCost(
      "claude-sonnet-4-20250514",
      1_000_000,
      0,
      config,
      {
        providerCost: 0.42,
      },
    );
    expect(result).toEqual({ cost: 0.42, source: "provider" });
  });

  it("prefers an explicit config entry over the bundled catalogue", () => {
    const result = resolveCost("claude-sonnet-4-20250514", 1_000_000, 0, {
      "claude-sonnet-4-20250514": { inputPerMTok: 99, outputPerMTok: 1 },
    });
    expect(result.source).toBe("config");
    expect(result.cost).toBeCloseTo(99);
  });

  it("falls back to the bundled catalogue", () => {
    const result = resolveCost(
      "claude-sonnet-4-20250514",
      1_000_000,
      1_000_000,
      {},
    );
    expect(result.source).toBe("builtin");
    expect(result.cost).toBeCloseTo(18);
  });

  it("can disable the bundled catalogue", () => {
    expect(
      resolveCost(
        "claude-sonnet-4-20250514",
        1000,
        1000,
        {},
        {
          builtin: false,
        },
      ),
    ).toEqual({ cost: null, source: null });
  });

  it("keeps computeCost config-only (no bundled fallback)", () => {
    expect(computeCost("claude-sonnet-4-20250514", 1000, 1000, {})).toBeNull();
  });
});
