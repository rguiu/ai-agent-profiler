import type { IncomingHttpHeaders } from "node:http";

/**
 * Attribution without a launcher: the client tells us who it is on the wire.
 *
 * `aap run` puts the session id in the base URL (`/<session>/<provider>`), which
 * is why it has to intercept every launch. Clients that already send a session
 * id of their own don't need that: the base URL stays constant, so it can live
 * in a config file (`aap route`), and the traffic is still attributed per
 * session. Claude Code sends `x-claude-code-session-id` on every request;
 * opencode sends `x-opencode-session` (the root session, stable across its
 * subagent children) and `x-opencode-session-id` (the current child session).
 *
 * Precedence is explicit > header > unattributed: a session id in the path
 * (benchmark pinning) or the active Bedrock/Ollama pin always wins, so `aap run`
 * keeps working unchanged.
 */
export const SESSION_HEADERS = [
  "x-aap-session",
  "x-claude-code-session-id",
  // Root session first: opencode's subagent requests carry the child in
  // `x-opencode-session-id` but keep the root here, so a launch and its
  // subagents stay in one session instead of splitting per child.
  "x-opencode-session",
  "x-opencode-session-id",
  // StackPilot names its sessions the same way opencode does. It needs its own
  // channel because the generic `x-aap-session` is dropped for Ollama traffic
  // (see sessionIdFromHeaders), and StackPilot runs local models over that route.
  "x-stackpilot-session",
] as const;

/** Same shape route.ts accepts for path session ids — it becomes a directory. */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_SESSION_ID_LEN = 128;
const MAX_CLIENT_LEN = 40;
const SAFE_CLIENT_RE = /^[A-Za-z0-9._-]+$/;

function headerValue(
  headers: IncomingHttpHeaders,
  name: string,
): string | null {
  const raw = headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Session id advertised by the client, or null when it doesn't send one.
 *
 * `includeExplicit: false` drops the generic `x-aap-session` channel and keeps
 * only the ids real agents advertise. Ollama uses that: a plain `/v1` client
 * should be recorded as an Ollama session, not under whatever name the app
 * decided to put in a header. */
export function sessionIdFromHeaders(
  headers: IncomingHttpHeaders,
  opts: { includeExplicit?: boolean } = {},
): string | null {
  const names =
    opts.includeExplicit === false
      ? SESSION_HEADERS.filter((name) => name !== "x-aap-session")
      : SESSION_HEADERS;
  for (const name of names) {
    const value = headerValue(headers, name);
    if (
      value &&
      value.length <= MAX_SESSION_ID_LEN &&
      SAFE_SESSION_ID_RE.test(value)
    ) {
      return value;
    }
  }
  return null;
}

// Ordered: the first match wins, so more specific products come first.
const USER_AGENT_CLIENTS: ReadonlyArray<[RegExp, string]> = [
  [/^claude-(cli|code)/i, "claude"],
  [/^opencode\//i, "opencode"],
  [/^pi(-coding-agent)?\//i, "pi"],
  [/^stackpilot\//i, "stackpilot"],
  [/^ollama\//i, "ollama-cli"],
  [/^aws-sdk-/i, "aws-sdk"],
  [/^python-httpx\//i, "httpx"],
];

function clientFromUserAgent(userAgent: string | null): string | null {
  if (!userAgent) return null;
  for (const [pattern, client] of USER_AGENT_CLIENTS) {
    if (pattern.test(userAgent)) return client;
  }
  // Claude Code's UA is stable (`claude-cli/2.x.y (external, cli)`), but a
  // gateway may rewrite it — fall back to a substring check on the products we
  // can recognise unambiguously.
  const lowered = userAgent.toLowerCase();
  if (lowered.includes("claude-code") || lowered.includes("claude-cli")) {
    return "claude";
  }
  if (lowered.includes("opencode")) return "opencode";
  if (lowered.includes("pi-coding-agent")) return "pi";
  return null;
}

/** Which agent is talking: `x-aap-client` when set, else derived from the UA.
 * `includeExplicit: false` ignores `x-aap-client` and trusts only the user
 * agent, so an app cannot name the Ollama session it happens to open. */
export function clientFromHeaders(
  headers: IncomingHttpHeaders,
  opts: { includeExplicit?: boolean } = {},
): string | null {
  if (opts.includeExplicit !== false) {
    const explicit = headerValue(headers, "x-aap-client");
    if (
      explicit &&
      explicit.length <= MAX_CLIENT_LEN &&
      SAFE_CLIENT_RE.test(explicit)
    ) {
      return explicit;
    }
  }
  return clientFromUserAgent(headerValue(headers, "user-agent"));
}

// `aap run` gives each launch its own `<session>.localhost` name, because
// OLLAMA_HOST cannot carry a session id in the path and loopback IP aliases
// need root on macOS. The name resolves to the same loopback address as any
// other request; only the Host header tells the sessions apart.
const SESSION_ALIAS_RE = /^([a-z0-9.-]{1,63})\.localhost(?::\d+)?$/i;

/** Alias hostname the client dialled, or null for the shared address. */
export function sessionAliasFromHeaders(
  headers: IncomingHttpHeaders,
): string | null {
  const host = headerValue(headers, "host");
  const match = SESSION_ALIAS_RE.exec(host ?? "");
  return match?.[1] === undefined
    ? null
    : `${match[1].toLowerCase()}.localhost`;
}
