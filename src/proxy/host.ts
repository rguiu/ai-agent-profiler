/**
 * Host-header allowlist for the local proxy/API.
 *
 * Binding to 127.0.0.1 stops other machines from connecting, but it does not
 * stop DNS rebinding: a malicious page can resolve `evil.example` to 127.0.0.1
 * and then talk to this server with `Host: evil.example`. Checking the Host
 * closes that hole without changing how agents connect (they use localhost,
 * 127.0.0.1, or `<session>.localhost` for Ollama).
 *
 * A wildcard bind is an explicit opt-in to remote access, so we do not reject
 * arbitrary hostnames there — that would break reverse proxies for users who
 * configured `server.host = "0.0.0.0"`. The default loopback bind is strict.
 */
export function isAllowedHost(
  hostHeader: string | undefined,
  bindHost: string,
): boolean {
  if (!hostHeader) return false;

  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }

  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  ) {
    return true;
  }

  // `aap run ollama` dials `<session>.localhost` (RFC 6761 loopback).
  if (hostname.endsWith(".localhost")) return true;

  const bind = bindHost.trim().toLowerCase();
  if (bind === "0.0.0.0" || bind === "::" || bind === "") return true;
  return hostname === bind;
}
