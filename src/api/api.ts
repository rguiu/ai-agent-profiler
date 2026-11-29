import { readFileSync, rmSync } from "node:fs";
import { parseComparisonDimension } from "../compare/dimensions.js";
import { buildAdvice } from "../advice/index.js";
import { analyzeSessionHealth } from "../health/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  analyzeIdleGaps,
  commandBreakdown,
  detectRegenerations,
  detectSearchReadChains,
} from "../analyze/index.js";
import { summarizeMessages, type TraceEvent } from "../parse/index.js";
import { recommend } from "../recommend/index.js";
import {
  isChunkKind,
  SNIPPET_START,
  SNIPPET_END,
  type ChunkKind,
  type SearchStore,
} from "../search/index.js";
import type { Store } from "../store/index.js";

export function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  store: Store,
  search?: SearchStore | null,
): boolean {
  if (pathname === "/search" || pathname.startsWith("/search/")) {
    handleSearch(req, res, pathname, search ?? null);
    return true;
  }

  if (pathname === "/sessions") {
    if (requireGet(req, res)) writeJson(res, 200, store.listSessions());
    return true;
  }

  if (pathname === "/health/sessions") {
    if (!requireGet(req, res)) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const limitRaw = intParam(url, "limit");
    if (limitRaw === false) {
      writeError(res, 400, "limit must be a non-negative integer");
      return true;
    }
    const limit = Math.min(100, limitRaw ?? 10);
    const results = store
      .listSessions()
      .slice(0, limit)
      .map((row) => {
        const detail = store.getSession(row.id);
        return detail ? analyzeSessionHealth(detail) : null;
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    writeJson(res, 200, results);
    return true;
  }

  if (pathname === "/advice") {
    if (!requireGet(req, res)) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const days = intParam(url, "since");
    const limit = intParam(url, "limit");
    if (days === false || limit === false) {
      writeError(res, 400, "since/limit must be non-negative integers");
      return true;
    }
    const since =
      days && days > 0
        ? new Date(Date.now() - days * 86_400_000).toISOString()
        : undefined;
    writeJson(
      res,
      200,
      buildAdvice(store, {
        since,
        limit: limit ? Math.min(100, limit) : 10,
      }),
    );
    return true;
  }

  const toolCallsMatch = pathname.match(/^\/sessions\/([^/]+)\/tool-calls$/);
  if (toolCallsMatch) {
    if (!requireGet(req, res)) return true;
    const id = decodeURIComponent(toolCallsMatch[1] ?? "");
    const s = store.resolveSessionId(id);
    if (!s) {
      writeError(res, 404, `session "${id}" not found`);
      return true;
    }
    writeJson(res, 200, store.sessionToolCalls(s));
    return true;
  }

  const healthMatch = pathname.match(/^\/sessions\/([^/]+)\/health$/);
  if (healthMatch) {
    if (!requireGet(req, res)) return true;
    const id = decodeURIComponent(healthMatch[1] ?? "");
    const s = store.resolveSessionId(id);
    if (!s) {
      writeError(res, 404, `session "${id}" not found`);
      return true;
    }
    const detail = store.getSession(s);
    if (!detail) {
      writeError(res, 404, `session "${id}" not found`);
      return true;
    }
    writeJson(res, 200, analyzeSessionHealth(detail));
    return true;
  }

  if (pathname.startsWith("/sessions/")) {
    if (req.method === "DELETE") {
      const id = extractId(pathname, "/sessions/");
      if (!id) {
        writeError(res, 404, "session id required");
        return true;
      }
      const s = store.resolveSessionId(id);
      if (!s) {
        writeError(res, 404, `session "${id}" not found`);
        return true;
      }
      const detail = store.getSession(s);
      for (const r of detail?.requests ?? []) {
        const reqDetail = store.getRequest(r.id);
        if (reqDetail?.trace_file) {
          try {
            rmSync(reqDetail.trace_file, { force: true });
          } catch {
            /* trace file may already be gone */
          }
        }
      }
      store.deleteSession(s);
      search?.deleteSession(s);
      writeJson(res, 200, { deleted: true });
      return true;
    }
    if (!requireGet(req, res)) return true;
    const id = extractId(pathname, "/sessions/");
    if (!id) {
      writeError(res, 404, "session id required");
      return true;
    }
    const detail = store.getSession(id);
    if (!detail) {
      writeError(res, 404, `session "${id}" not found`);
      return true;
    }
    const regenMap = detectRegenerations(
      detail.requests.map((r) => ({
        id: r.id,
        startedAt: r.started_at,
        inputTokens: r.input_tokens,
        cachedInputTokens: r.cached_input_tokens,
        cacheCreationInputTokens: r.cache_creation_input_tokens,
        outputTokens: r.output_tokens,
      })),
    );
    const regenerations = Object.fromEntries(regenMap);
    const chainCalls = store.sessionToolCalls(id);
    const chains = detectSearchReadChains(chainCalls);
    writeJson(res, 200, {
      ...detail,
      recommendations: recommend(detail, chains),
      regenerations,
      searchReadChains: chains,
      health: analyzeSessionHealth(detail),
    });
    return true;
  }

  const messagesMatch = pathname.match(/^\/requests\/([^/]+)\/messages$/);
  if (messagesMatch) {
    if (!requireGet(req, res)) return true;
    const id = decodeURIComponent(messagesMatch[1] ?? "");
    const detail = store.getRequest(id);
    if (!detail) {
      writeError(res, 404, `request "${id}" not found`);
      return true;
    }
    if (!detail.trace_file) {
      writeError(res, 404, `request "${id}" has no trace`);
      return true;
    }
    const events = readEvents(detail.trace_file) as TraceEvent[];
    writeJson(res, 200, summarizeMessages(events));
    return true;
  }

  if (pathname.startsWith("/requests/")) {
    if (!requireGet(req, res)) return true;
    const id = extractId(pathname, "/requests/");
    if (!id) {
      writeError(res, 404, "request id required");
      return true;
    }
    const detail = store.getRequest(id);
    if (!detail) {
      writeError(res, 404, `request "${id}" not found`);
      return true;
    }
    if (wantsEvents(req) && detail.trace_file) {
      detail.events = readEvents(detail.trace_file);
    }
    writeJson(res, 200, detail);
    return true;
  }

  if (pathname === "/stats") {
    if (requireGet(req, res)) writeJson(res, 200, store.stats());
    return true;
  }

  if (pathname === "/compare") {
    if (!requireGet(req, res)) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const byRaw = url.searchParams.get("by") ?? "model";
    let by: ReturnType<typeof parseComparisonDimension>;
    try {
      by = parseComparisonDimension(byRaw);
    } catch (err) {
      writeError(res, 400, (err as Error).message);
      return true;
    }
    const days = intParam(url, "since");
    if (days === false) {
      writeError(res, 400, "since must be a number of days");
      return true;
    }
    const since =
      days && days > 0
        ? new Date(Date.now() - days * 86_400_000).toISOString()
        : undefined;
    const project = url.searchParams.get("project") ?? undefined;
    writeJson(res, 200, {
      by,
      since: since ?? null,
      project: project ?? null,
      groups: store.groupedComparison(by, { since, project }),
    });
    return true;
  }

  if (pathname === "/kinds") {
    if (requireGet(req, res)) writeJson(res, 200, store.kindBreakdown());
    return true;
  }

  if (pathname === "/tools") {
    if (requireGet(req, res)) writeJson(res, 200, store.globalToolUsage());
    return true;
  }

  if (pathname === "/commands") {
    if (!requireGet(req, res)) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const prefix = url.searchParams.get("session");
    let sessionId: string | undefined;
    if (prefix) {
      sessionId = store.resolveSessionId(prefix);
      if (!sessionId) {
        writeError(res, 404, `session "${prefix}" not found`);
        return true;
      }
    }
    writeJson(res, 200, commandBreakdown(store.bashToolCalls(sessionId)));
    return true;
  }

  if (pathname === "/stats/idle-gaps") {
    if (!requireGet(req, res)) return true;
    writeJson(res, 200, analyzeIdleGaps(store.requestTimestamps()));
    return true;
  }

  if (pathname === "/stats/latency") {
    if (!requireGet(req, res)) return true;
    const stats = store.latencyStats();
    writeJson(res, 200, {
      byModel: Object.fromEntries(stats.byModel),
      byKind: Object.fromEntries(stats.byKind),
    });
    return true;
  }

  if (pathname === "/stats/trend") {
    if (!requireGet(req, res)) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const days = Math.max(
      1,
      Math.min(365, parseInt(url.searchParams.get("days") ?? "30", 10) || 30),
    );
    writeJson(res, 200, store.trend(days));
    return true;
  }

  if (pathname === "/models") {
    if (!requireGet(req, res)) return true;
    writeJson(res, 200, store.modelSummaries());
    return true;
  }

  if (pathname === "/projects") {
    if (!requireGet(req, res)) return true;
    writeJson(res, 200, store.projects());
    return true;
  }

  if (pathname === "/tools/errors") {
    if (!requireGet(req, res)) return true;
    writeJson(res, 200, store.toolErrorRates());
    return true;
  }

  return false;
}

function requireGet(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === "GET") return true;
  writeError(res, 405, `method ${req.method ?? "?"} not allowed`);
  return false;
}

// GET /search?q=&kind=&session=&tool=&file=&repo=&model=&provider=&project=
//            &errors=1&limit=&offset=      (paged: returns hits + total)
// GET /search/status
// GET /search/facets                        (distinct providers/projects/tools)
// GET /search/chunks/{uid}  (full text of one indexed chunk)
function handleSearch(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  search: SearchStore | null,
): void {
  if (!requireGet(req, res)) return;
  if (!search) {
    writeError(res, 503, "search index disabled ([search] enabled = false)");
    return;
  }

  if (pathname === "/search/status") {
    writeJson(res, 200, search.status());
    return;
  }

  if (pathname === "/search/facets") {
    writeJson(res, 200, search.facets());
    return;
  }

  const chunkMatch = pathname.match(/^\/search\/chunks\/(.+)$/);
  if (chunkMatch) {
    const uid = decodeURIComponent(chunkMatch[1] ?? "");
    const chunk = search.getChunk(uid);
    if (!chunk) {
      writeError(res, 404, `chunk "${uid}" not found`);
      return;
    }
    writeJson(res, 200, chunk);
    return;
  }

  if (pathname !== "/search") {
    writeError(res, 404, "not found");
    return;
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const q = url.searchParams.get("q") ?? "";
  const kindParam = url.searchParams.get("kind");
  let kinds: ChunkKind[] | undefined;
  if (kindParam) {
    const parsed = kindParam.split(",").filter(isChunkKind);
    if (parsed.length === 0) {
      writeError(res, 400, `invalid kind "${kindParam}"`);
      return;
    }
    kinds = parsed;
  }
  const limit = intParam(url, "limit");
  const offset = intParam(url, "offset");
  if (limit === false || offset === false) {
    writeError(res, 400, "limit/offset must be non-negative integers");
    return;
  }

  const page = search.searchPage({
    query: q,
    session: url.searchParams.get("session") ?? undefined,
    kinds,
    tool: url.searchParams.get("tool") ?? undefined,
    file: url.searchParams.get("file") ?? undefined,
    repo: url.searchParams.get("repo") ?? undefined,
    model: url.searchParams.get("model") ?? undefined,
    provider: url.searchParams.get("provider") ?? undefined,
    project: url.searchParams.get("project") ?? undefined,
    errorsOnly: url.searchParams.get("errors") === "1",
    since: url.searchParams.get("since") ?? undefined,
    until: url.searchParams.get("until") ?? undefined,
    limit,
    offset,
  });
  writeJson(res, 200, {
    query: q,
    markers: { start: SNIPPET_START, end: SNIPPET_END },
    ...page,
  });
}

// undefined = absent, false = invalid, number = parsed value.
function intParam(url: URL, name: string): number | undefined | false {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return false;
  return value;
}

function extractId(pathname: string, prefix: string): string | null {
  const rest = decodeURIComponent(pathname.slice(prefix.length));
  if (rest.length === 0 || rest.includes("/")) return null;
  return rest;
}

function wantsEvents(req: IncomingMessage): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams.get("events") === "1";
}

function readEvents(traceFile: string): unknown[] {
  try {
    const content = readFileSync(traceFile, "utf8");
    const events: unknown[] = [];
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) events.push(JSON.parse(trimmed));
    }
    return events;
  } catch {
    return [];
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function writeError(
  res: ServerResponse,
  status: number,
  message: string,
): void {
  writeJson(res, status, { error: message });
}
