import { readFileSync } from "node:fs";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type McpSurface } from "../config/index.js";
import { buildAdvice } from "../advice/index.js";
import { parseComparisonDimension } from "../compare/dimensions.js";
import { analyzeSessionHealth } from "../health/index.js";
import {
  analyzeIdleGaps,
  commandBreakdown,
  detectSearchReadChains,
} from "../analyze/index.js";
import { collectSummaries } from "./compare.js";
import { recommend } from "../recommend/index.js";
import {
  openSearchStore,
  SNIPPET_START,
  SNIPPET_END,
  type ChunkKind,
  type SearchHit,
  type SearchStore,
} from "../search/index.js";
import {
  openStore,
  QUERY_MAX_CHARS,
  QUERY_MAX_ROWS,
  QUERY_MAX_ROWS_CEILING,
  runCappedQuery,
  type Store,
} from "../store/index.js";
import { describeCapabilities } from "./mcp-describe.js";

function readEvents(traceFile: string): unknown[] | undefined {
  try {
    const content = readFileSync(traceFile, "utf8");
    return content
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return undefined;
  }
}

function jsonResult(value: unknown): {
  content: { type: "text"; text: string }[];
} {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

// Replace the raw snippet control markers with visible ones for LLM output.
function readableHits(hits: SearchHit[]): SearchHit[] {
  return hits.map((h) => ({
    ...h,
    snippet: h.snippet
      .replaceAll(SNIPPET_START, "«")
      .replaceAll(SNIPPET_END, "»"),
  }));
}

interface SessionGroup {
  session_id: string;
  repo: string | null;
  cwd: string | null;
  first_hit_ts: string | null;
  hit_count: number;
  files: string[];
  samples: { kind: string; tool_name: string | null; snippet: string }[];
}

// Collapse chunk hits (BM25-ordered, best first) into per-session groups so
// tools return "which sessions dealt with this" instead of raw fragments.
function groupBySession(hits: SearchHit[], maxSessions: number) {
  const groups = new Map<string, SessionGroup>();
  for (const hit of readableHits(hits)) {
    let group = groups.get(hit.session_id);
    if (!group) {
      if (groups.size >= maxSessions) continue;
      group = {
        session_id: hit.session_id,
        repo: hit.repo,
        cwd: hit.cwd,
        first_hit_ts: hit.ts,
        hit_count: 0,
        files: [],
        samples: [],
      };
      groups.set(hit.session_id, group);
    }
    group.hit_count++;
    if (hit.ts && (!group.first_hit_ts || hit.ts < group.first_hit_ts)) {
      group.first_hit_ts = hit.ts;
    }
    if (hit.file_path && !group.files.includes(hit.file_path)) {
      group.files.push(hit.file_path);
    }
    if (group.samples.length < 3) {
      group.samples.push({
        kind: hit.kind,
        tool_name: hit.tool_name,
        snippet: hit.snippet,
      });
    }
  }
  return [...groups.values()];
}

function registerSearchTools(server: McpServer, search: SearchStore): void {
  server.tool(
    "search_history",
    "Full-text search (BM25) across everything captured from past coding sessions: prompts, model responses, tool calls, tool results, and errors. Use before re-exploring a problem — e.g. search_history('ZMQ port race'). Returns matching snippets with session/request ids; follow up with get_session or get_request for detail.",
    {
      query: z.string().describe("Search terms (quoted phrases supported)"),
      session: z.string().optional().describe("Restrict to one session id"),
      repo: z.string().optional().describe("Repo substring filter"),
      provider: z
        .string()
        .optional()
        .describe("Provider filter (e.g. anthropic, deepseek)"),
      project: z
        .string()
        .optional()
        .describe("Project filter — matches repo or cwd substring"),
      kind: z
        .enum(["prompt", "response", "tool_call", "tool_result", "error"])
        .optional()
        .describe("Restrict to one chunk kind"),
      limit: z.number().optional().describe("Max hits (default 20)"),
    },
    async ({ query, session, repo, provider, project, kind, limit }) => {
      const hits = search.search({
        query,
        session,
        repo,
        provider,
        project,
        kinds: kind ? [kind] : undefined,
        limit,
      });
      return jsonResult(readableHits(hits));
    },
  );

  server.tool(
    "search_edits",
    "Find past edits/writes touching a file: tool calls whose arguments target a matching file path (Edit/Write/patch args include the changed content). Optional full-text query narrows within those, e.g. search_edits(file='src/store.py', query='advisory lock').",
    {
      file: z.string().describe("File path substring (e.g. src/store.py)"),
      query: z.string().optional().describe("Optional search terms"),
      session: z.string().optional().describe("Restrict to one session id"),
      limit: z.number().optional().describe("Max hits (default 20)"),
    },
    async ({ file, query, session, limit }) => {
      const hits = search.search({
        query: query ?? "",
        file,
        session,
        kinds: ["tool_call"],
        limit,
      });
      return jsonResult(readableHits(hits));
    },
  );

  server.tool(
    "search_errors",
    "Search past errors: failed tool results, HTTP error responses, and proxy-captured error events. E.g. search_errors('NullPointerException'). Empty query lists recent errors.",
    {
      query: z.string().optional().describe("Search terms (optional)"),
      session: z.string().optional().describe("Restrict to one session id"),
      limit: z.number().optional().describe("Max hits (default 20)"),
    },
    async ({ query, session, limit }) => {
      const hits = search.search({
        query: query ?? "",
        session,
        errorsOnly: true,
        limit,
      });
      return jsonResult(readableHits(hits));
    },
  );

  server.tool(
    "find_previous_fix",
    "Find sessions where a symbol/term was previously worked on: searches past edits and model explanations, grouped by session with sample snippets and touched files. E.g. find_previous_fix(symbol='TCPStore').",
    {
      symbol: z.string().describe("Symbol, error, or concept to look up"),
      limit: z.number().optional().describe("Max sessions (default 5)"),
    },
    async ({ symbol, limit }) => {
      const kinds: ChunkKind[] = ["tool_call", "response"];
      const hits = search.search({ query: symbol, kinds, limit: 200 });
      return jsonResult(groupBySession(hits, limit ?? 5));
    },
  );

  server.tool(
    "recall_session",
    'Answer "have we solved anything similar before?": free-text search across all captured content, grouped into the most relevant past sessions with sample snippets. Follow up with get_session(id) for the full detail.',
    {
      query: z.string().describe("What you are about to work on"),
      limit: z.number().optional().describe("Max sessions (default 5)"),
    },
    async ({ query, limit }) => {
      const hits = search.search({ query, limit: 200 });
      return jsonResult(groupBySession(hits, limit ?? 5));
    },
  );

  server.tool(
    "search_status",
    "Search index health: how many requests are indexed, failures, chunk count, last index time.",
    {},
    async () => jsonResult(search.status()),
  );
}

function registerTools(server: McpServer, store: Store): void {
  server.tool(
    "list_sessions",
    "List captured sessions with rolled-up metrics",
    {},
    async () => ({
      content: [{ type: "text", text: JSON.stringify(store.listSessions()) }],
    }),
  );

  server.tool(
    "get_session",
    "Full detail for one session: metadata, requests, and analysis",
    { id: z.string().describe("Session id") },
    async ({ id }) => {
      const detail = store.getSession(id);
      if (!detail)
        return {
          content: [{ type: "text", text: `Session "${id}" not found` }],
        };
      return {
        content: [{ type: "text", text: JSON.stringify(detail) }],
      };
    },
  );

  server.tool(
    "get_request",
    "One request: metadata, metrics, tool calls, and optionally raw trace events",
    {
      id: z.string().describe("Request id"),
      events: z
        .enum(["0", "1"])
        .optional()
        .describe("Include raw trace events (1) or not (0, default)"),
    },
    async ({ id, events }) => {
      const detail = store.getRequest(id);
      if (!detail)
        return {
          content: [{ type: "text", text: `Request "${id}" not found` }],
        };
      if (events === "1" && detail.trace_file) {
        detail.events = readEvents(detail.trace_file);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(detail) }],
      };
    },
  );

  server.tool(
    "search_requests",
    "Find requests by provider, model, or tool name",
    {
      provider: z
        .string()
        .optional()
        .describe("Provider name (e.g. anthropic, deepseek)"),
      model: z
        .string()
        .optional()
        .describe("Model substring (e.g. claude-sonnet)"),
      tool: z
        .string()
        .optional()
        .describe("Tool name (requests containing this tool call)"),
      limit: z.string().optional().describe("Max results (default 50)"),
    },
    async ({ provider, model, tool, limit: limitStr }) => {
      const limit = limitStr ? Number(limitStr) : 50;
      const where: string[] = [];
      const params: Array<string | number> = [];

      if (tool) {
        where.push("tc.name = ?");
        params.push(tool);
      }
      if (provider) {
        where.push("r.provider = ?");
        params.push(provider);
      }
      if (model) {
        where.push("m.model LIKE '%' || ? || '%'");
        params.push(model);
      }
      params.push(limit);

      const join = tool ? "JOIN tool_calls tc ON tc.request_id = r.id" : "";
      const distinct = tool ? "DISTINCT " : "";
      const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";

      const sql = `SELECT ${distinct}r.id, r.session_id, r.provider, r.method, r.path, r.status, r.latency_ms, r.started_at, m.model, m.input_tokens, m.output_tokens, m.cost, m.stop_reason
               FROM requests r
               ${join}
               LEFT JOIN metrics m ON m.request_id = r.id
               ${whereClause}
               ORDER BY r.started_at DESC LIMIT ?`;

      const rows = store.rawQuery(sql, ...params);
      return {
        content: [{ type: "text", text: JSON.stringify(rows) }],
      };
    },
  );

  server.tool(
    "recommend",
    "Analyse a session and return actionable findings (repeated file reads, redundant tool calls, high token amplification, context duplication, context growth)",
    { id: z.string().describe("Session id") },
    async ({ id }) => {
      const detail = store.getSession(id);
      if (!detail)
        return {
          content: [{ type: "text", text: `Session "${id}" not found` }],
        };
      const chains = detectSearchReadChains(store.sessionToolCalls(id));
      return {
        content: [
          { type: "text", text: JSON.stringify(recommend(detail, chains)) },
        ],
      };
    },
  );

  server.tool(
    "session_health",
    "Deterministic health report for one session: status/score and evidence-linked issues (cache regeneration, low cache hit, request errors, unpriced/missing-model requests, unknown formats, missing usage, tool error loops, context growth, repeated reads). Use this before recommending fixes.",
    { id: z.string().describe("Session id") },
    async ({ id }) => {
      const detail = store.getSession(id);
      if (!detail)
        return {
          content: [{ type: "text", text: `Session "${id}" not found` }],
        };
      return jsonResult(analyzeSessionHealth(detail));
    },
  );

  server.tool(
    "get_advice",
    "Cross-session priorities: aggregate deterministic session-health issues across recent sessions, ranked by severity and prevalence. Use at the start of a review or when deciding what to fix next.",
    {
      sinceDays: z
        .number()
        .optional()
        .describe("Only analyse sessions seen in the last N days"),
      limit: z.number().optional().describe("Max advice items (default 10)"),
    },
    async ({ sinceDays, limit }) => {
      const since =
        sinceDays && sinceDays > 0
          ? new Date(Date.now() - sinceDays * 86_400_000).toISOString()
          : undefined;
      return jsonResult(
        buildAdvice(store, {
          since,
          limit: limit ? Math.min(100, limit) : 10,
        }),
      );
    },
  );

  server.tool(
    "compare",
    "Compare two or more sessions side by side (requests, tokens, cost, tool calls, tool result tokens, wall time, recommendation count)",
    { ids: z.array(z.string()).describe("Session ids to compare") },
    async ({ ids }) => {
      const { summaries, missing } = collectSummaries(store, ids);
      return {
        content: [
          { type: "text", text: JSON.stringify({ summaries, missing }) },
        ],
      };
    },
  );

  server.tool(
    "compare_groups",
    "Compare aggregate metrics across models, clients/harnesses, providers, projects, or a session tag. Returns sessions, requests, cost, cost/request, tokens, cache hit rate, tool calls, tool-result tokens, errors, latency and models per group. Use `harness` for the `harness` meta tag, `meta.<key>` for any other tag.",
    {
      by: z
        .string()
        .describe(
          "model | client | provider | project | harness | kind | meta.<tag>",
        ),
      sinceDays: z
        .number()
        .optional()
        .describe("Only include requests from the last N days"),
      project: z.string().optional().describe("Filter by cwd substring"),
    },
    async ({ by: byRaw, sinceDays, project }) => {
      let by: ReturnType<typeof parseComparisonDimension>;
      try {
        by = parseComparisonDimension(byRaw);
      } catch (err) {
        return {
          content: [{ type: "text", text: (err as Error).message }],
          isError: true,
        };
      }
      const since =
        sinceDays && sinceDays > 0
          ? new Date(Date.now() - sinceDays * 86_400_000).toISOString()
          : undefined;
      const groups = store.groupedComparison(by, { since, project });
      return jsonResult({
        by,
        since: since ?? null,
        project: project ?? null,
        groups,
      });
    },
  );

  server.tool(
    "command_breakdown",
    "Break down shell (bash) commands the agent ran, grouped by program, with call counts and cumulative result tokens — shows which commands cost the most context.",
    {
      session: z
        .string()
        .optional()
        .describe("Optional session id to scope to"),
    },
    async ({ session }) => {
      const rows = commandBreakdown(store.bashToolCalls(session));
      return {
        content: [{ type: "text", text: JSON.stringify(rows) }],
      };
    },
  );

  server.tool(
    "stats",
    "Global aggregate stats (sessions, requests, tokens, cost)",
    {},
    async () => ({
      content: [{ type: "text", text: JSON.stringify(store.stats()) }],
    }),
  );

  server.tool(
    "top_tools",
    "Tool-usage breakdown: tool name, call count, and cumulative result tokens",
    {},
    async () => ({
      content: [
        { type: "text", text: JSON.stringify(store.globalToolUsage()) },
      ],
    }),
  );

  server.tool(
    "idle_gaps",
    "Distribution of idle gaps between requests across all sessions, bucketed into <5m (cache alive), 5m-1h (1h TTL would help), >1h (keep-alive needed).",
    {},
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(analyzeIdleGaps(store.requestTimestamps())),
        },
      ],
    }),
  );

  server.tool(
    "projects",
    "All projects (cwd + repo) with session count, total cost, and total tokens.",
    {},
    async () => ({
      content: [{ type: "text", text: JSON.stringify(store.projects()) }],
    }),
  );

  server.tool(
    "session_timeline",
    "Sessions grouped by day with count, request count, and total cost. Use to spot trends over time.",
    {
      days: z
        .number()
        .optional()
        .describe("How many days back to look. Omit for all-time."),
    },
    async ({ days }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(store.sessionTimeline(days)),
        },
      ],
    }),
  );

  server.tool(
    "session_lengths",
    "Per-session stats: request count, cost, and total tokens. Sorted by largest first. Use to find expensive or long-running sessions.",
    {},
    async () => ({
      content: [{ type: "text", text: JSON.stringify(store.sessionLengths()) }],
    }),
  );

  server.tool(
    "raw_sql",
    "Run a read-only SQL query against the profiler's SQLite database. Tables: sessions, requests, metrics, tool_calls. Use for custom analysis.",
    { sql: z.string().describe("SQL SELECT statement") },
    async ({ sql }) => {
      try {
        const result = store.rawQuery(sql);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `Query error: ${(err as Error).message}` },
          ],
        };
      }
    },
  );
}

// Default surface: one query tool plus the catalogue that makes the query tool
// usable. Result caps are hard — a full-table SELECT was the main way an agent
// blew its context through this server.
export function registerQueryTools(server: McpServer, store: Store): void {
  server.tool(
    "query",
    `Run one read-only SELECT against the profiler's SQLite database (sessions, requests, metrics, tool_calls, and the pre-built v_* views). Call describe() first for the schema, the views, and worked queries — it answers most questions without you writing SQL.

Rules: a single SELECT statement (no PRAGMA, ATTACH, multiple statements, or CTEs starting with WITH). Name the columns you need — SELECT * on requests is 10k+ rows. Results are capped at ${QUERY_MAX_ROWS} rows / ${QUERY_MAX_CHARS} chars by default (max_rows up to ${QUERY_MAX_ROWS_CEILING}); a truncated result ends with a --- TRUNCATED --- marker stating how many rows were dropped, so narrow the query or aggregate instead of re-running it.`,
    {
      sql: z.string().describe("One read-only SELECT statement"),
      max_rows: z
        .number()
        .optional()
        .describe(
          `Rows to return (default ${QUERY_MAX_ROWS}, max ${QUERY_MAX_ROWS_CEILING})`,
        ),
    },
    async ({ sql, max_rows }) => {
      try {
        const result = runCappedQuery(store, sql, { maxRows: max_rows });
        return {
          content: [{ type: "text" as const, text: result.text }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Query error: ${(err as Error).message}`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  server.tool(
    "describe",
    "Capability catalogue for this profiler: every table and column with types, the v_* views that replace the old per-question tools, and worked example queries (session summary, tool breakdown, compare sessions, idle gaps, health). Call this once, then use query(sql).",
    {},
    async () => jsonResult(describeCapabilities(store)),
  );
}

export interface McpSurfaceDeps {
  store: Store;
  search: SearchStore | null;
  surface: McpSurface;
}

/**
 * Register the tools for one surface. "query" (default) is `query` + `describe`;
 * "classic" is the original 23 named tools, still reachable for prompts written
 * against them.
 *
 * Search tools need the FTS index, so classic mode exposes 17 store tools when
 * search is disabled and 23 when it is enabled.
 */
export function registerMcpSurface(
  server: McpServer,
  deps: McpSurfaceDeps,
): void {
  if (deps.surface === "classic") {
    registerTools(server, deps.store);
    if (deps.search) registerSearchTools(server, deps.search);
    return;
  }
  registerQueryTools(server, deps.store);
}

export async function mcp(): Promise<void> {
  const config = loadConfig();
  const store = openStore(config.storage.dir);
  const searchStore = config.search.enabled
    ? openSearchStore(config.storage.dir)
    : null;

  const server = new McpServer({ name: "aap", version: "1" });
  registerMcpSurface(server, {
    store,
    search: searchStore,
    surface: config.mcp.surface,
  });

  let closed = false;
  const closeStore = (): void => {
    if (closed) return;
    closed = true;
    store.close();
    searchStore?.close();
  };
  process.on("SIGINT", () => {
    closeStore();
    process.exit(0);
  });
  process.on("exit", closeStore);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise(() => {});
}
