import { describe, expect, it } from "vitest";
import {
  claudeSettingsPatch,
  clientConfigPath,
  configHasPatch,
  isRouted,
  mergeConfig,
  opencodeConfigPatch,
  piModelsPatch,
  providerBaseUrl,
  stackpilotConfigPatch,
} from "./route-config.js";

const ORIGIN = "http://127.0.0.1:8080";

const providers = {
  anthropic: { upstream: "https://api.anthropic.com" },
  openai: { upstream: "https://api.openai.com" },
  deepseek: { upstream: "https://api.deepseek.com" },
  bedrock: { upstream: "https://bedrock-runtime.eu-west-1.amazonaws.com" },
};

describe("providerBaseUrl", () => {
  it("lets Claude Code append its own /v1 path", () => {
    expect(
      providerBaseUrl(ORIGIN, "anthropic", providers.anthropic, false),
    ).toBe(`${ORIGIN}/anthropic`);
  });

  it("includes the provider api path for OpenAI-compatible clients", () => {
    expect(
      providerBaseUrl(ORIGIN, "anthropic", providers.anthropic, true),
    ).toBe(`${ORIGIN}/anthropic/v1`);
    expect(
      providerBaseUrl(
        ORIGIN,
        "deepseek",
        { upstream: "https://api.deepseek.com", apiPath: "/beta" },
        true,
      ),
    ).toBe(`${ORIGIN}/deepseek/beta`);
  });
});

describe("claudeSettingsPatch", () => {
  it("routes Anthropic, OpenAI and Bedrock in one settings file", () => {
    expect(claudeSettingsPatch(ORIGIN, providers)).toEqual({
      env: {
        ANTHROPIC_BASE_URL: `${ORIGIN}/anthropic`,
        OPENAI_BASE_URL: `${ORIGIN}/openai`,
        ANTHROPIC_BEDROCK_BASE_URL: ORIGIN,
        ENABLE_TOOL_SEARCH: "true",
      },
    });
  });

  it("only routes the providers the config has", () => {
    expect(
      claudeSettingsPatch(ORIGIN, { anthropic: providers.anthropic }),
    ).toEqual({
      env: {
        ANTHROPIC_BASE_URL: `${ORIGIN}/anthropic`,
        ENABLE_TOOL_SEARCH: "true",
      },
    });
    expect(claudeSettingsPatch(ORIGIN, {})).toEqual({});
  });

  // The launcher used to be the only place these were set; without it they
  // have to live in the settings file the shell and IDE both read.
  it("carries the Claude Code optimisations the launcher would set", () => {
    // Off first-party Anthropic: no deferred tool schemas (400), and auto mode
    // would nag because its classifier only runs on Anthropic's API.
    const gateway = { anthropic: { upstream: "https://gw.internal.dev" } };
    expect(claudeSettingsPatch(ORIGIN, gateway, { env: {} })).toEqual({
      env: {
        ANTHROPIC_BASE_URL: `${ORIGIN}/anthropic`,
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
      },
    });
    // Bedrock is a different API: same treatment.
    expect(
      claudeSettingsPatch(ORIGIN, providers, {
        env: { CLAUDE_CODE_USE_BEDROCK: "1" },
      }),
    ).toMatchObject({ env: { CLAUDE_CODE_AUTO_MODE_SERVER: "0" } });
  });

  it("respects an explicit opt-out in the ambient environment", () => {
    // A settings `env` value beats the exported variable, so writing it would
    // silently override what the user asked for.
    expect(
      claudeSettingsPatch(ORIGIN, providers, {
        env: {
          ENABLE_TOOL_SEARCH: "false",
          CLAUDE_CODE_AUTO_MODE_SERVER: "1",
        },
      }),
    ).toEqual({
      env: {
        ANTHROPIC_BASE_URL: `${ORIGIN}/anthropic`,
        OPENAI_BASE_URL: `${ORIGIN}/openai`,
        ANTHROPIC_BEDROCK_BASE_URL: ORIGIN,
      },
    });
  });

  it("writes the native 1h prompt cache TTL on --cache-1h", () => {
    expect(claudeSettingsPatch(ORIGIN, providers, { cacheTtl: "1h" })).toEqual({
      env: {
        ANTHROPIC_BASE_URL: `${ORIGIN}/anthropic`,
        OPENAI_BASE_URL: `${ORIGIN}/openai`,
        ANTHROPIC_BEDROCK_BASE_URL: ORIGIN,
        ENABLE_TOOL_SEARCH: "true",
      },
      promptCacheTtl: "1h",
      subagentPromptCacheTtl: "1h",
    });
  });
});

describe("opencodeConfigPatch", () => {
  it("sets one baseURL per configured provider, api path included", () => {
    expect(opencodeConfigPatch(ORIGIN, providers)).toEqual({
      provider: {
        anthropic: { options: { baseURL: `${ORIGIN}/anthropic/v1` } },
        openai: { options: { baseURL: `${ORIGIN}/openai/v1` } },
        deepseek: { options: { baseURL: `${ORIGIN}/deepseek/v1` } },
        bedrock: { options: { baseURL: `${ORIGIN}/bedrock/v1` } },
      },
    });
  });
});

describe("piModelsPatch", () => {
  it("only touches provider ids pi already knows", () => {
    // deepseek/bedrock are configured in aap but are not built-in pi provider
    // ids: adding them without models/api would break pi's model list.
    expect(piModelsPatch(ORIGIN, providers)).toEqual({
      providers: {
        anthropic: { baseUrl: `${ORIGIN}/anthropic/v1` },
        openai: { baseUrl: `${ORIGIN}/openai/v1` },
      },
    });
  });
});

describe("mergeConfig", () => {
  it("keeps unrelated keys and existing provider settings", () => {
    const existing = {
      $schema: "https://json.schemastore.org/claude-code-settings.json",
      permissions: { allow: ["Bash(npm test)"] },
      env: { FOO: "bar" },
    };
    expect(
      mergeConfig(existing, { env: { ANTHROPIC_BASE_URL: ORIGIN } }),
    ).toEqual({
      $schema: "https://json.schemastore.org/claude-code-settings.json",
      permissions: { allow: ["Bash(npm test)"] },
      env: { FOO: "bar", ANTHROPIC_BASE_URL: ORIGIN },
    });
  });

  it("replaces scalars and arrays instead of merging them", () => {
    expect(mergeConfig({ a: [1, 2], b: "x" }, { a: [3] })).toEqual({
      a: [3],
      b: "x",
    });
  });

  it("builds a config from nothing", () => {
    expect(mergeConfig({}, { env: { A: "1" } })).toEqual({ env: { A: "1" } });
  });
});

describe("isRouted", () => {
  it("detects a config that already points at the proxy", () => {
    const routed = mergeConfig({}, claudeSettingsPatch(ORIGIN, providers));
    expect(isRouted("claude", routed, ORIGIN)).toBe(true);
    expect(isRouted("claude", { env: {} }, ORIGIN)).toBe(false);
    expect(
      isRouted(
        "claude",
        { env: { ANTHROPIC_BASE_URL: "https://x.dev" } },
        ORIGIN,
      ),
    ).toBe(false);
  });
});

describe("configHasPatch", () => {
  it("is true only when every patched leaf is already present", () => {
    const routed = mergeConfig({}, opencodeConfigPatch(ORIGIN, providers));
    const patch = opencodeConfigPatch(ORIGIN, providers);
    expect(configHasPatch(routed, patch)).toBe(true);

    // A sibling provider routed earlier must not hide one added later.
    const withOllama = opencodeConfigPatch(ORIGIN, {
      ...providers,
      ollama: { upstream: "http://127.0.0.1:11434" },
    });
    expect(configHasPatch(routed, withOllama)).toBe(false);
    expect(configHasPatch(mergeConfig(routed, withOllama), withOllama)).toBe(
      true,
    );
  });

  it("compares scalars and arrays exactly", () => {
    expect(configHasPatch({ a: [1, 2], b: "x" }, { a: [1, 2] })).toBe(true);
    expect(configHasPatch({ a: [1, 2], b: "x" }, { a: [1] })).toBe(false);
    expect(configHasPatch({ b: "x" }, { b: "x" })).toBe(true);
    expect(configHasPatch({ b: "y" }, { b: "x" })).toBe(false);
    expect(configHasPatch("x", { b: "x" })).toBe(false);
  });
});

describe("clientConfigPath", () => {
  it("uses each agent's user-level config file", () => {
    expect(clientConfigPath("claude", "/h")).toBe("/h/.claude/settings.json");
    expect(clientConfigPath("opencode", "/h")).toBe(
      "/h/.config/opencode/opencode.json",
    );
    expect(clientConfigPath("pi", "/h")).toBe("/h/.pi/agent/models.json");
    expect(clientConfigPath("stackpilot", "/h")).toBe(
      "/h/.stackpilot/config.toml",
    );
  });
});

describe("stackpilotConfigPatch", () => {
  const withOllama = {
    ...providers,
    ollama: { upstream: "http://127.0.0.1:11434" },
  };

  it("routes to Ollama by default: local and credential-free", () => {
    expect(stackpilotConfigPatch(ORIGIN, withOllama)).toEqual({
      provider: { name: "ollama", baseUrl: `${ORIGIN}/ollama` },
    });
  });

  it("routes to the Anthropic upstream when Ollama is not configured", () => {
    expect(stackpilotConfigPatch(ORIGIN, providers)).toEqual({
      provider: { name: "anthropic", baseUrl: `${ORIGIN}/anthropic` },
    });
  });

  it("keeps the provider the config already chose", () => {
    // A Claude setup must not be silently repointed at a local model.
    expect(
      stackpilotConfigPatch(ORIGIN, withOllama, {
        existing: {
          provider: { name: "anthropic", model: "claude-haiku-4-5" },
        },
      }),
    ).toEqual({
      provider: { name: "anthropic", baseUrl: `${ORIGIN}/anthropic` },
    });
  });

  it("leaves the origin bare for Bedrock, which appends its own model path", () => {
    expect(
      stackpilotConfigPatch(ORIGIN, withOllama, {
        existing: { provider: { name: "bedrock" } },
      }),
    ).toEqual({ provider: { name: "bedrock", baseUrl: ORIGIN } });
  });

  it("only writes the transport keys, never the model or credentials", () => {
    const patch = stackpilotConfigPatch(ORIGIN, withOllama, {
      existing: { provider: { name: "ollama" }, maxTokens: 32000 },
    });
    expect(Object.keys(patch.provider as object).sort()).toEqual([
      "baseUrl",
      "name",
    ]);
    expect(configHasPatch({ provider: { name: "ollama" } }, patch)).toBe(false);
  });

  it("skips a config file that names a provider aap does not serve", () => {
    expect(
      stackpilotConfigPatch(
        ORIGIN,
        {},
        { existing: { provider: { name: "x" } } },
      ),
    ).toEqual({});
  });
});
