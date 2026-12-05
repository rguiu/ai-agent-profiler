import type { ProviderConfig } from "../config/index.js";
import { claudeEnvOptimizations } from "./claude-env.js";
import { shellProfilePath } from "./shell-profile.js";

/**
 * Client configuration for transparent routing.
 *
 * The proxy accepts a constant base URL per provider (`/<provider>/…`); the
 * session comes from a request header (see proxy/attribution.ts). That means an
 * agent can be pointed at the proxy by a config file it already reads, with no
 * launcher and no wrapper — these are the edits `aap route` applies.
 *
 * Everything here is a pure function over the *existing* config object so the
 * merge is testable and never clobbers unrelated keys.
 */

export type ClientId = "claude" | "opencode" | "pi" | "ollama";

export const CLIENT_IDS: readonly ClientId[] = [
  "claude",
  "opencode",
  "pi",
  "ollama",
];

/** Providers whose base URL an agent can be pointed at directly. */
type Providers = Readonly<Record<string, ProviderConfig>>;

export interface ClientPatchOptions {
  /** Ambient environment the routing was chosen in. `aap run` reads it to gate
   * the Claude Code optimisations (Bedrock/Vertex selected, explicit opt-outs);
   * `aap route` has no child process, so it passes the user's shell env and the
   * optimisations land in the settings file instead. */
  env?: NodeJS.ProcessEnv;
  /** `--cache-1h`: write Claude Code's native one-hour prompt cache TTL. */
  cacheTtl?: "1h";
}

/** Base URL an agent should use for a provider. Mirrors `buildProviderEnv`:
 * Claude Code appends `/v1/messages` itself, OpenAI-compatible clients do not
 * (opencode and pi take the API path as part of the base URL). */
export function providerBaseUrl(
  origin: string,
  name: string,
  cfg: ProviderConfig,
  includeApiPath: boolean,
): string {
  return includeApiPath
    ? `${origin}/${name}${cfg.apiPath ?? "/v1"}`
    : `${origin}/${name}`;
}

/**
 * Claude Code: `~/.claude/settings.json` `env` block. User scope (not project)
 * so it applies to terminal, IDE and desktop sessions without a trust prompt.
 *
 * The `env` block is also where the launcher-only optimisations go, because a
 * settings value overwrites the same variable exported in the shell — so we
 * only write the ones the ambient env hasn't already decided.
 */
export function claudeSettingsPatch(
  origin: string,
  providers: Providers,
  opts: ClientPatchOptions = {},
): Record<string, unknown> {
  const env: Record<string, string> = {};
  if (providers.anthropic) {
    env.ANTHROPIC_BASE_URL = providerBaseUrl(
      origin,
      "anthropic",
      providers.anthropic,
      false,
    );
  }
  if (providers.openai) {
    env.OPENAI_BASE_URL = providerBaseUrl(
      origin,
      "openai",
      providers.openai,
      false,
    );
  }
  // Claude Code reads ANTHROPIC_BEDROCK_BASE_URL only with
  // CLAUDE_CODE_USE_BEDROCK=1, so both routes can coexist in one file.
  if (providers.bedrock) {
    env.ANTHROPIC_BEDROCK_BASE_URL = origin;
  }
  // ENABLE_TOOL_SEARCH (deferred tool schemas) and
  // CLAUDE_CODE_AUTO_MODE_SERVER (off first-party Anthropic) — the same gating
  // `aap run` applies, so demoting the launcher doesn't drop them.
  Object.assign(env, claudeEnvOptimizations(providers, opts.env ?? {}));

  const patch: Record<string, unknown> = {};
  if (Object.keys(env).length > 0) patch.env = env;
  // Claude Code ≥ 2.1.242 has a first-class TTL key. Setting it here beats the
  // proxy rewrite `aap run --cache-1h` uses, which needs per-session meta the
  // proxy can't have when nothing wraps the launch. Both keys so subagents,
  // compaction and title requests match the main conversation.
  if (opts.cacheTtl === "1h") {
    patch.promptCacheTtl = "1h";
    patch.subagentPromptCacheTtl = "1h";
  }
  return patch;
}

/** opencode: `~/.config/opencode/opencode.json` — one baseURL per provider. */
export function opencodeConfigPatch(
  origin: string,
  providers: Providers,
): Record<string, unknown> {
  const provider: Record<string, unknown> = {};
  for (const [name, cfg] of Object.entries(providers)) {
    provider[name] = {
      options: { baseURL: providerBaseUrl(origin, name, cfg, true) },
    };
  }
  return Object.keys(provider).length > 0 ? { provider } : {};
}

/** Provider ids pi resolves on its own. Any other id would need `api`/`models`,
 * which is not what routing an existing setup should do. */
const PI_PROVIDERS: readonly string[] = ["anthropic", "openai", "ollama"];

/** pi: `~/.pi/agent/models.json` — overriding only `baseUrl` keeps pi's bundled
 * models and authentication for that provider. */
export function piModelsPatch(
  origin: string,
  providers: Providers,
): Record<string, unknown> {
  const routeable: Record<string, unknown> = {};
  for (const name of PI_PROVIDERS) {
    const cfg = providers[name];
    if (!cfg) continue;
    routeable[name] = {
      baseUrl: providerBaseUrl(origin, name, cfg, true),
    };
  }
  return Object.keys(routeable).length > 0 ? { providers: routeable } : {};
}

/** Shallow-merge `patch` into `base`, recursing into plain objects. Arrays and
 * scalars from the patch replace the existing value. */
export function mergeConfig(
  base: unknown,
  patch: unknown,
): Record<string, unknown> {
  if (!isRecord(base)) return { ...(patch as Record<string, unknown>) };
  if (!isRecord(patch)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const existing = out[key];
    out[key] =
      isRecord(existing) && isRecord(value)
        ? mergeConfig(existing, value)
        : value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Absolute path of a client's config file. */
export function clientConfigPath(
  client: ClientId,
  home: string,
  env: NodeJS.ProcessEnv = {},
): string {
  switch (client) {
    case "claude": {
      // Claude Code supports an alternate config directory (e.g. a profile per
      // project) and reads settings.json from it.
      const dir = env.CLAUDE_CONFIG_DIR;
      return dir ? `${dir}/settings.json` : `${home}/.claude/settings.json`;
    }
    case "opencode": {
      // opencode follows the XDG base directory on Linux/macOS.
      const configHome = env.XDG_CONFIG_HOME || `${home}/.config`;
      return `${configHome}/opencode/opencode.json`;
    }
    case "pi":
      return `${home}/.pi/agent/models.json`;
    case "ollama":
      // Not a config file: ollama's launcher rewrites the agent's provider from
      // OLLAMA_HOST, so `aap route` owns a scoped function in the login profile.
      return shellProfilePath(home, env) ?? `${home}/.zshrc`;
  }
}

/**
 * Files a client may load *beside* the one `aap` writes, or instead of it.
 *
 * opencode accepts `opencode.jsonc`; users often keep the model/schema there and
 * let `aap route` own `opencode.json`. Reading both lets `aap route` report a
 * conflict instead of claiming a client is unrouted.
 */
export function alternateConfigPaths(
  client: ClientId,
  home: string,
  env: NodeJS.ProcessEnv = {},
): string[] {
  if (client !== "opencode") return [];
  return [clientConfigPath(client, home, env).replace(/\.json$/, ".jsonc")];
}

export function clientPatch(
  client: ClientId,
  origin: string,
  providers: Providers,
  opts: ClientPatchOptions = {},
): Record<string, unknown> {
  switch (client) {
    case "claude":
      return claudeSettingsPatch(origin, providers, opts);
    case "opencode":
      return opencodeConfigPatch(origin, providers);
    case "pi":
      return piModelsPatch(origin, providers);
    case "ollama":
      // OLLAMA_HOST carries no path, and the daemon is not a config file —
      // `aap route --write ollama` prints the export instead of editing .zshrc.
      return {};
  }
}

/** Does this config already point at `origin`? Used by the status report. */
export function isRouted(
  client: ClientId,
  config: unknown,
  origin: string,
): boolean {
  const needle = origin;
  const hits: string[] = [];
  collectStrings(config, hits);
  return hits.some((value) => value.includes(needle));
}

/**
 * Whether every leaf in `patch` is already present in `config`.
 *
 * `isRouted` only asks whether *any* URL points at the proxy, so a config routed
 * for one provider looks routed after the user adds another. Routing must be
 * idempotent without ignoring a provider that was configured later, so compare
 * against the patch itself.
 */
export function configHasPatch(config: unknown, patch: unknown): boolean {
  if (isRecord(patch)) {
    if (!isRecord(config)) return false;
    return Object.entries(patch).every(
      ([key, value]) => key in config && configHasPatch(config[key], value),
    );
  }
  if (Array.isArray(patch)) {
    return (
      Array.isArray(config) && JSON.stringify(config) === JSON.stringify(patch)
    );
  }
  return config === patch;
}

/**
 * Undo the leaves `patch` wrote, using `original` (the backup) as the source of
 * truth for what they were before.
 *
 * `aap route --undo` must not restore the whole backup: users edit these files
 * after routing (adding MCP servers, models, permissions), and restoring the
 * backup would silently throw those edits away. A leaf is reverted only while
 * it still equals what `aap` wrote; a user-changed value is kept.
 */
export function revertPatch(
  current: unknown,
  patch: unknown,
  original: unknown,
): unknown {
  if (!isRecord(patch) || !isRecord(current)) return current;
  const before = isRecord(original) ? original : {};
  const out: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in out)) continue;
    const currentValue = out[key];
    if (isRecord(value)) {
      if (!isRecord(currentValue)) continue;
      const next = revertPatch(currentValue, value, before[key]);
      if (
        isRecord(next) &&
        Object.keys(next).length === 0 &&
        !(key in before)
      ) {
        delete out[key];
      } else {
        out[key] = next;
      }
      continue;
    }
    if (!deepEqual(currentValue, value)) continue;
    if (key in before) out[key] = before[key];
    else delete out[key];
  }
  return out;
}

export interface RoutingConflict {
  /** Key path inside the client config, e.g. `["env","ANTHROPIC_BASE_URL"]`. */
  path: string[];
  current: string;
  next: string;
}

/**
 * Existing URLs that `aap` would replace and that point at an origin the user
 * chose deliberately — a gateway, another proxy, a self-hosted endpoint — rather
 * than the provider's own API or an earlier `aap` origin.
 */
export function findRoutingConflicts(
  existing: unknown,
  patch: unknown,
  allowedOrigins: ReadonlySet<string>,
  prefix: string[] = [],
): RoutingConflict[] {
  if (!isRecord(existing) || !isRecord(patch)) return [];
  const conflicts: RoutingConflict[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in existing)) continue;
    const current = existing[key];
    const path = [...prefix, key];
    if (isRecord(value)) {
      conflicts.push(
        ...findRoutingConflicts(current, value, allowedOrigins, path),
      );
      continue;
    }
    if (
      typeof value === "string" &&
      typeof current === "string" &&
      current !== value &&
      /^https?:\/\//i.test(current)
    ) {
      const origin = originOfUrl(current);
      if (origin !== null && !allowedOrigins.has(origin)) {
        conflicts.push({ path, current, next: value });
      }
    }
  }
  return conflicts;
}

/** `https://api.example.com/v1` → `https://api.example.com`. Null when invalid. */
export function originOfUrl(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => key in b && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      collectStrings(item, out, depth + 1);
    }
  }
}
