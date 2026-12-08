import {
  QUERY_MAX_CHARS,
  QUERY_MAX_ROWS,
  QUERY_MAX_ROWS_CEILING,
  type SqliteColumn,
  type Store,
} from "../store/index.js";

export interface QueryExample {
  question: string;
  sql: string;
}

// Every deleted tool answered one of these questions. Keeping worked queries
// next to the schema means a model can reconstruct the macro without 22 tool
// definitions in its context.
export const QUERY_EXAMPLES: QueryExample[] = [
  {
    question:
      "What sessions exist, and what did each cost? (list_sessions, projects, stats)",
    sql: "SELECT session_id, harness, cwd, started_at, request_count, input_tokens, output_tokens, cost FROM v_session_summary ORDER BY last_seen_at DESC LIMIT 20",
  },
  {
    question:
      "Full request-by-request detail for the most recent session (get_session, session_timeline). Swap the subquery for a literal session id to inspect another one.",
    sql: "SELECT request_id, started_at, model, status, latency_ms, input_tokens, cached_input_tokens, output_tokens, cost, tool_call_count FROM v_request_detail WHERE session_id = (SELECT session_id FROM v_session_summary ORDER BY last_seen_at DESC LIMIT 1) ORDER BY started_at LIMIT 20",
  },
  {
    question:
      "Which tools cost the most context? (top_tools, command_breakdown — filter tool IN ('Bash','bash','shell'))",
    sql: "SELECT tool, SUM(calls) AS calls, SUM(result_tokens) AS result_tokens, SUM(error_count) AS errors FROM v_tool_breakdown GROUP BY tool ORDER BY result_tokens DESC LIMIT 20",
  },
  {
    question:
      "Compare the two most recent sessions side by side (compare, session_lengths)",
    sql: "SELECT session_id, request_count, input_tokens, output_tokens, ROUND(cost, 4) AS cost, ROUND(cost / NULLIF(request_count, 0), 5) AS cost_per_request, error_requests FROM v_session_summary WHERE session_id IN (SELECT session_id FROM v_session_summary ORDER BY last_seen_at DESC LIMIT 2)",
  },
  {
    question:
      "How long are the idle gaps between requests? (idle_gaps — tells you whether prompt caching or keep-alive would help)",
    sql: "SELECT CASE WHEN gap_ms < 300000 THEN '<5m' WHEN gap_ms <= 3600000 THEN '5m-1h' ELSE '>1h' END AS bucket, COUNT(*) AS gaps, ROUND(AVG(gap_ms)) AS avg_gap_ms FROM v_idle_gaps GROUP BY bucket ORDER BY avg_gap_ms",
  },
  {
    question:
      "Where are the errors, slow requests, and cache-write spikes? (session_health, recommend)",
    sql: "SELECT session_id, COUNT(*) AS requests, SUM(CASE WHEN status >= 400 OR request_error IS NOT NULL THEN 1 ELSE 0 END) AS errors, ROUND(AVG(latency_ms)) AS avg_latency_ms, SUM(cache_creation_input_tokens) AS cache_write_tokens, ROUND(SUM(cost), 4) AS cost FROM v_request_detail GROUP BY session_id HAVING errors > 0 OR avg_latency_ms > 5000 ORDER BY errors DESC LIMIT 20",
  },
];

function formatColumn(column: SqliteColumn): string {
  const type = column.type || "ANY";
  const parts = [`${column.name} ${type}`];
  if (column.pk) parts.push("PK");
  if (column.notnull) parts.push("NOT NULL");
  return parts.join(" ");
}

/**
 * The capability catalogue behind the MCP `describe` tool: real schema read from
 * sqlite_master, the views that replace the old tools, and worked queries.
 */
export function describeCapabilities(store: Store): Record<string, unknown> {
  const shapes = (names: string[]) =>
    names.map((name) => ({
      name,
      columns: store.tableColumns(name).map(formatColumn),
    }));

  return {
    database: "aap.sqlite (local SQLite, read-only, one statement per call)",
    tool: "query({ sql, max_rows? })",
    caps: {
      max_rows_default: QUERY_MAX_ROWS,
      max_rows_ceiling: QUERY_MAX_ROWS_CEILING,
      max_chars: QUERY_MAX_CHARS,
      note: "Whichever cap is hit first truncates the result and appends a --- TRUNCATED --- marker.",
    },
    tables: shapes(store.listTables()),
    views: shapes(store.listViews()),
    examples: QUERY_EXAMPLES,
    notes: [
      "Only a single SELECT is accepted: PRAGMA, ATTACH, multiple statements, and CTEs that start with WITH are rejected. Write the join out instead.",
      "Select only the columns you need. requests has 10k+ rows and wide text columns, so SELECT * truncates to a handful of rows; project columns or aggregate first.",
      "Cost per model: SELECT model, requests, input_tokens, cached_input_tokens, output_tokens, ROUND(cost, 4) AS cost, cache_hit_pct FROM v_model_usage ORDER BY cost DESC LIMIT 20.",
      "Shell commands: SELECT tool, SUM(calls) AS calls, SUM(result_tokens) AS result_tokens FROM v_tool_breakdown WHERE lower(tool) IN ('bash', 'shell', 'sh') GROUP BY tool.",
      "Cross-session priorities (get_advice) need request-level inspection: start from v_session_summary ORDER BY error_requests DESC, then drill into v_request_detail for the session.",
      "Free-text search over prompts, responses, tool results and errors lives in a separate index (search.sqlite) and is not reachable from SQL. Set AAP_MCP_SURFACE=classic to expose search_history, search_edits, search_errors, find_previous_fix, recall_session.",
    ],
  };
}
