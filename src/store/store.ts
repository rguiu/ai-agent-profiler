import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { commandBreakdown, type CommandStat } from "../analyze/index.js";
import type { SessionInfo } from "../session/index.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  client        TEXT,
  cwd           TEXT,
  repo          TEXT,
  started_at    TEXT,
  first_seen_at TEXT,
  last_seen_at  TEXT,
  meta          TEXT,
  title         TEXT,
  summary       TEXT
);

CREATE TABLE IF NOT EXISTS requests (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL,
  provider       TEXT NOT NULL,
  method         TEXT,
  path           TEXT,
  trace_file     TEXT,
  started_at     TEXT,
  ended_at       TEXT,
  status         INTEGER,
  latency_ms     INTEGER,
  request_bytes  INTEGER,
  response_bytes INTEGER,
  error          TEXT,
  -- Trace parsing state, so a request whose trace is missing or corrupt is
  -- retried a bounded number of times instead of on every parse tick.
  parse_attempts INTEGER NOT NULL DEFAULT 0,
  parse_error    TEXT,
  keep_alive     INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_requests_session ON requests (session_id);
CREATE INDEX IF NOT EXISTS idx_requests_started ON requests (started_at);

CREATE TABLE IF NOT EXISTS metrics (
  request_id      TEXT PRIMARY KEY,
  format          TEXT,
  model           TEXT,
  input_tokens    INTEGER,
  output_tokens   INTEGER,
  stop_reason     TEXT,
  streaming       INTEGER,
  tool_call_count INTEGER,
  cost            REAL,
  cost_source     TEXT,
  parsed_at       TEXT,
  message_count   INTEGER,
  system_tokens   INTEGER,
  tools_defined   INTEGER,
  tools_tokens    INTEGER,
  cached_input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,
  kind            TEXT
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    TEXT NOT NULL,
  ordinal       INTEGER NOT NULL,
  name          TEXT NOT NULL,
  arguments     TEXT,
  tool_id       TEXT,
  result_bytes  INTEGER,
  result_tokens INTEGER
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_request ON tool_calls (request_id);


`;

// Read-only views so the questions the classic MCP tools answered are one
// SELECT each. `query` is the whole MCP surface by default, so the joins live
// here instead of in 22 tool implementations. Definitions are stable; a name
// that already exists is left alone (CREATE VIEW IF NOT EXISTS).
export const VIEWS = `
CREATE VIEW IF NOT EXISTS v_session_summary AS
SELECT s.id AS session_id,
       s.client,
       COALESCE(json_extract(s.meta, '$.harness'), s.client) AS harness,
       s.cwd,
       s.repo,
       s.title,
       s.summary,
       s.started_at,
       s.last_seen_at,
       COUNT(r.id) AS request_count,
       COALESCE(SUM(m.input_tokens), 0) + COALESCE(SUM(m.cached_input_tokens), 0) AS input_tokens,
       COALESCE(SUM(m.cached_input_tokens), 0) AS cached_input_tokens,
       COALESCE(SUM(m.cache_creation_input_tokens), 0) AS cache_creation_tokens,
       COALESCE(SUM(m.output_tokens), 0) AS output_tokens,
       COALESCE(SUM(m.cost), 0) AS cost,
       COALESCE(SUM(m.tool_call_count), 0) AS tool_calls,
       GROUP_CONCAT(DISTINCT r.provider) AS providers,
       GROUP_CONCAT(DISTINCT m.model) AS models,
       SUM(CASE WHEN r.error IS NOT NULL OR r.status >= 400 THEN 1 ELSE 0 END) AS error_requests
FROM sessions s
LEFT JOIN requests r ON r.session_id = s.id
LEFT JOIN metrics m ON m.request_id = r.id
GROUP BY s.id;

CREATE VIEW IF NOT EXISTS v_request_detail AS
SELECT r.id AS request_id,
       r.session_id,
       s.cwd,
       s.repo,
       r.provider,
       r.method,
       r.path,
       r.started_at,
       r.ended_at,
       r.status,
       r.latency_ms,
       r.request_bytes,
       r.response_bytes,
       r.error AS request_error,
       r.keep_alive,
       m.model,
       m.format,
       m.kind,
       m.input_tokens,
       m.output_tokens,
       m.cached_input_tokens,
       m.cache_creation_input_tokens,
       m.cost,
       m.cost_source,
       m.stop_reason,
       m.streaming,
       m.message_count,
       m.system_tokens,
       m.tools_defined,
       m.tools_tokens,
       (SELECT COUNT(*) FROM tool_calls tc WHERE tc.request_id = r.id) AS tool_call_count,
       (SELECT COALESCE(SUM(tc.result_tokens), 0) FROM tool_calls tc WHERE tc.request_id = r.id) AS tool_result_tokens
FROM requests r
JOIN sessions s ON s.id = r.session_id
LEFT JOIN metrics m ON m.request_id = r.id;

CREATE VIEW IF NOT EXISTS v_tool_breakdown AS
SELECT r.session_id AS session_id,
       tc.name AS tool,
       COUNT(*) AS calls,
       COALESCE(SUM(tc.result_tokens), 0) AS result_tokens,
       COALESCE(SUM(CASE WHEN tc.error = 'error' OR tc.error = 'timeout' THEN 1 ELSE 0 END), 0) AS error_count
FROM tool_calls tc
JOIN requests r ON r.id = tc.request_id
GROUP BY r.session_id, tc.name;

CREATE VIEW IF NOT EXISTS v_model_usage AS
SELECT COALESCE(m.model, '(unknown)') AS model,
       COALESCE(r.provider, '(unknown)') AS provider,
       COUNT(*) AS requests,
       COALESCE(SUM(m.input_tokens), 0) AS input_tokens,
       COALESCE(SUM(m.cached_input_tokens), 0) AS cached_input_tokens,
       COALESCE(SUM(m.cache_creation_input_tokens), 0) AS cache_creation_tokens,
       COALESCE(SUM(m.output_tokens), 0) AS output_tokens,
       COALESCE(SUM(m.cost), 0) AS cost,
       CASE
         WHEN SUM(COALESCE(m.input_tokens, 0) + COALESCE(m.cached_input_tokens, 0)) > 0
         THEN ROUND(100.0 * SUM(COALESCE(m.cached_input_tokens, 0))
                    / SUM(COALESCE(m.input_tokens, 0) + COALESCE(m.cached_input_tokens, 0)), 1)
         ELSE 0
       END AS cache_hit_pct
FROM requests r
LEFT JOIN metrics m ON m.request_id = r.id
GROUP BY m.model, r.provider;

CREATE VIEW IF NOT EXISTS v_idle_gaps AS
SELECT session_id,
       started_at,
       prev_at,
       ROUND((julianday(started_at) - julianday(prev_at)) * 86400000.0) AS gap_ms
FROM (
  SELECT r.session_id,
         r.started_at,
         LAG(r.started_at) OVER (PARTITION BY r.session_id ORDER BY r.started_at) AS prev_at
  FROM requests r
  WHERE r.started_at IS NOT NULL AND COALESCE(r.keep_alive, 0) = 0
)
WHERE prev_at IS NOT NULL;
`;

// A trace that cannot be read (deleted dir, corrupt NDJSON, unfinished write…)
// is retried on the next parse tick, but only up to this many attempts, so a
// permanently broken trace does not produce log lines forever. `aap parse --all`
// still retries failed requests explicitly.
export const PARSE_MAX_ATTEMPTS = 3;

// Shape of one row from `PRAGMA table_info(...)`, used by the MCP `describe`
// tool to publish the schema without hardcoding it.
export interface SqliteColumn {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

export interface RequestRow {
  id: string;
  sessionId: string;
  provider: string;
  method: string;
  path: string;
  traceFile: string;
  startedAt: string;
  keepAlive?: number;
}

export interface RequestFinish {
  status: number | null;
  latencyMs: number;
  requestBytes: number;
  responseBytes: number;
  endedAt: string;
  error: string | null;
}

export interface ParseTarget {
  id: string;
  trace_file: string;
  session_id: string;
}

// A parsed request ready for search indexing, joined with the session and
// metrics metadata that gets denormalized onto every chunk.
export interface SearchIndexTarget {
  id: string;
  session_id: string;
  trace_file: string;
  started_at: string | null;
  provider: string | null;
  model: string | null;
  request_kind: string | null;
  repo: string | null;
  cwd: string | null;
  client: string | null;
}

export interface MetricsRow {
  requestId: string;
  format: string;
  model: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheCreationTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
  streaming: number;
  toolCallCount: number;
  cost: number | null;
  /** Where the cost came from: provider | config | builtin. */
  costSource?: string | null;
  parsedAt: string;
  messageCount: number;
  systemTokens: number;
  toolsDefined: number;
  toolsTokens: number;
  kind: string;
}

export interface SessionSummary {
  id: string;
  client: string | null;
  cwd: string | null;
  repo: string | null;
  started_at: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  request_count: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost: number;
  tool_calls: number;
  meta: Record<string, string> | null;
  title: string | null;
  summary: string | null;
  /** Distinct route providers seen in the session (e.g. `opencode`+`ollama`). */
  providers: string[];
}

export interface SessionRow {
  id: string;
  client: string | null;
  cwd: string | null;
  repo: string | null;
  started_at: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  meta: Record<string, string> | null;
  title: string | null;
  summary: string | null;
}

export interface SessionRequest {
  id: string;
  provider: string;
  method: string | null;
  path: string | null;
  status: number | null;
  latency_ms: number | null;
  started_at: string | null;
  ended_at: string | null;
  request_bytes: number | null;
  response_bytes: number | null;
  error: string | null;
  format: string | null;
  model: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  stop_reason: string | null;
  cost: number | null;
  cost_source?: string | null;
  tool_call_count: number | null;
  kind: string | null;
}

export interface SessionDetail {
  session: SessionRow;
  requests: SessionRequest[];
  analysis: SessionAnalysis;
}

export interface ToolCall {
  ordinal: number;
  name: string;
  arguments: string | null;
  tool_id: string | null;
  result_bytes: number | null;
  result_tokens: number | null;
  error: ToolError | null;
}

export interface ToolCallInput {
  id: string;
  name: string;
  arguments: string;
}

export interface RequestDetail {
  id: string;
  session_id: string;
  provider: string;
  method: string | null;
  path: string | null;
  trace_file: string | null;
  started_at: string | null;
  ended_at: string | null;
  status: number | null;
  latency_ms: number | null;
  request_bytes: number | null;
  response_bytes: number | null;
  error: string | null;
  format: string | null;
  model: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  stop_reason: string | null;
  streaming: number | null;
  tool_call_count: number | null;
  cost: number | null;
  cost_source?: string | null;
  parsed_at: string | null;
  message_count: number | null;
  system_tokens: number | null;
  tools_defined: number | null;
  tools_tokens: number | null;
  kind: string | null;
  keep_alive: number | null;
  toolCalls: ToolCall[];
  events?: unknown[];
}

export interface Stats {
  sessions: number;
  requests: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  cost: number;
}

export interface KindBreakdown {
  kind: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cost: number;
}

export interface ToolUsage {
  name: string;
  count: number;
  result_tokens: number;
  error_count: number;
}

export type ToolError = "success" | "error" | "timeout" | "unknown";

export interface ModelSummary {
  model: string;
  provider: string;
  request_count: number;
  session_count: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  cost: number;
  latency_p50: number | null;
  latency_p95: number | null;
  cache_hit_rate: number;
  tool_calls: number;
}

/** Per-model cost coverage, used by `aap pricing check` and data-quality advice. */
export interface ModelCostStatus {
  model: string;
  requests: number;
  unpriced: number;
  cost: number;
}

/**
 * Aggregation dimensions for `aap compare --by`.
 * `meta:<key>` groups by a session tag (`aap run --meta harness=…`), which is
 * how benchmarks and harness experiments should be labelled.
 */
export type ComparisonDimension =
  | "model"
  | "client"
  | "provider"
  | "project"
  | "harness"
  | "kind"
  | `meta:${string}`;

export interface ComparisonGroup {
  label: string;
  sessions: number;
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cost: number;
  toolCalls: number;
  resultTokens: number;
  errors: number;
  avgLatencyMs: number | null;
  models: string[];
}

export interface LatencyStats {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  count: number;
}

export interface TrendPoint {
  date: string;
  cached_tokens: number;
  total_tokens: number;
  cache_hit_rate: number;
  cost: number;
  requests: number;
}

export interface RepeatedToolCall {
  name: string;
  arguments: string | null;
  count: number;
}

export interface GrowthPoint {
  id: string;
  started_at: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
}

export interface SessionContext {
  requests: number;
  system_tokens_total: number;
  tools_tokens_total: number;
  input_tokens_total: number;
  cached_input_tokens_total: number;
}

export interface SessionToolCall {
  request_id: string;
  started_at: string | null;
  ordinal: number;
  name: string;
  arguments: string | null;
  result_tokens: number | null;
}

export interface SessionAnalysis {
  toolUsage: ToolUsage[];
  repeated: RepeatedToolCall[];
  growth: GrowthPoint[];
  context: SessionContext;
  commands: CommandStat[];
}

export class Store {
  private readonly upsertSessionStmt;
  private readonly insertRequestStmt;
  private readonly finishRequestStmt;
  private readonly allTargetsStmt;
  private readonly pendingTargetsStmt;
  private readonly markParseFailureStmt;
  private readonly clearParseFailureStmt;
  private readonly searchIndexTargetsStmt;
  private readonly upsertMetricsStmt;
  private readonly deleteToolCallsStmt;
  private readonly insertToolCallStmt;
  private readonly recordToolResultStmt;
  private readonly replaceToolCallsTxn: (
    requestId: string,
    calls: readonly ToolCallInput[],
  ) => void;
  private readonly listSessionsStmt;
  private readonly getSessionStmt;
  private readonly getSessionRequestsStmt;
  private readonly getRequestStmt;
  private readonly getToolCallsStmt;
  private readonly statsStmt;
  private readonly kindBreakdownStmt;
  private readonly toolUsageGlobalStmt;
  private readonly toolUsageSessionStmt;
  private readonly repeatedToolCallsStmt;
  private readonly contextGrowthStmt;
  private readonly sessionContextStmt;
  private readonly sessionToolCallsStmt;
  private readonly modelSummariesStmt;
  private readonly latencyByModelStmt;
  private readonly latencyByKindStmt;
  private readonly trendStmt;
  constructor(private readonly db: Database.Database) {
    this.upsertSessionStmt = db.prepare(`
      INSERT INTO sessions (id, client, cwd, repo, started_at, first_seen_at, last_seen_at, meta)
      VALUES (@id, @client, @cwd, @repo, @started_at, @now, @now, @meta)
      ON CONFLICT(id) DO UPDATE SET
        client       = COALESCE(excluded.client, sessions.client),
        cwd          = COALESCE(excluded.cwd, sessions.cwd),
        repo         = COALESCE(excluded.repo, sessions.repo),
        started_at   = COALESCE(sessions.started_at, excluded.started_at),
        last_seen_at = excluded.last_seen_at,
        meta         = COALESCE(excluded.meta, sessions.meta)
    `);
    this.insertRequestStmt = db.prepare(`
      INSERT INTO requests (id, session_id, provider, method, path, trace_file, started_at, keep_alive)
      VALUES (@id, @session_id, @provider, @method, @path, @trace_file, @started_at, @keep_alive)
    `);
    this.finishRequestStmt = db.prepare(`
      UPDATE requests SET
        status         = @status,
        latency_ms     = @latency_ms,
        request_bytes  = @request_bytes,
        response_bytes = @response_bytes,
        ended_at       = @ended_at,
        error          = @error
      WHERE id = @id
    `);
    this.allTargetsStmt = db.prepare(`
      SELECT id, trace_file, session_id FROM requests WHERE trace_file IS NOT NULL
      ORDER BY started_at ASC, id ASC
    `);
    this.pendingTargetsStmt = db.prepare(`
      SELECT r.id, r.trace_file, r.session_id FROM requests r
      LEFT JOIN metrics m ON m.request_id = r.id
      WHERE m.request_id IS NULL
        AND r.trace_file IS NOT NULL
        AND r.ended_at IS NOT NULL
        AND r.parse_attempts < @maxAttempts
      ORDER BY r.started_at ASC, r.id ASC
    `);
    this.markParseFailureStmt = db.prepare(`
      UPDATE requests SET
        parse_attempts = parse_attempts + 1,
        parse_error    = @error
      WHERE id = @id
      RETURNING parse_attempts
    `);
    this.clearParseFailureStmt = db.prepare(`
      UPDATE requests SET parse_attempts = 0, parse_error = NULL WHERE id = ?
    `);
    // Only parsed requests qualify for search indexing: the metrics JOIN
    // guarantees model/kind are available and the trace was readable.
    // Ordered oldest-first so history dedup attributes content to the request
    // where it first appeared.
    this.searchIndexTargetsStmt = db.prepare(`
      SELECT r.id, r.session_id, r.trace_file, r.started_at, r.provider,
             m.model, m.kind AS request_kind,
             s.repo, s.cwd, s.client
      FROM requests r
      JOIN metrics m ON m.request_id = r.id
      JOIN sessions s ON s.id = r.session_id
      WHERE r.trace_file IS NOT NULL AND r.ended_at IS NOT NULL
      ORDER BY r.started_at ASC
    `);
    this.upsertMetricsStmt = db.prepare(`
      INSERT INTO metrics (request_id, format, model, input_tokens, output_tokens,
                           stop_reason, streaming, tool_call_count, cost, cost_source, parsed_at,
                           message_count, system_tokens, tools_defined, tools_tokens,
                           cached_input_tokens, cache_creation_input_tokens, kind)
      VALUES (@request_id, @format, @model, @input_tokens, @output_tokens,
              @stop_reason, @streaming, @tool_call_count, @cost, @cost_source, @parsed_at,
              @message_count, @system_tokens, @tools_defined, @tools_tokens,
              @cached_input_tokens, @cache_creation_input_tokens, @kind)
      ON CONFLICT(request_id) DO UPDATE SET
        format          = excluded.format,
        model           = excluded.model,
        input_tokens    = excluded.input_tokens,
        output_tokens   = excluded.output_tokens,
        stop_reason     = excluded.stop_reason,
        streaming       = excluded.streaming,
        tool_call_count = excluded.tool_call_count,
        cost            = excluded.cost,
        cost_source     = excluded.cost_source,
        parsed_at       = excluded.parsed_at,
        message_count   = excluded.message_count,
        system_tokens   = excluded.system_tokens,
        tools_defined   = excluded.tools_defined,
        tools_tokens    = excluded.tools_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_creation_input_tokens = excluded.cache_creation_input_tokens,
        kind            = excluded.kind
    `);
    this.deleteToolCallsStmt = db.prepare(
      `DELETE FROM tool_calls WHERE request_id = ?`,
    );
    this.insertToolCallStmt = db.prepare(`
      INSERT INTO tool_calls (request_id, ordinal, name, arguments, tool_id)
      VALUES (@request_id, @ordinal, @name, @arguments, @tool_id)
    `);
    this.recordToolResultStmt = db.prepare(`
      UPDATE tool_calls SET result_bytes = @bytes, result_tokens = @tokens, error = @error
      WHERE tool_id = @tool_id
    `);
    this.replaceToolCallsTxn = db.transaction(
      (requestId: string, calls: readonly ToolCallInput[]) => {
        this.deleteToolCallsStmt.run(requestId);
        calls.forEach((call, ordinal) => {
          this.insertToolCallStmt.run({
            request_id: requestId,
            ordinal,
            name: call.name,
            arguments: call.arguments === "" ? null : call.arguments,
            tool_id: call.id === "" ? null : call.id,
          });
        });
      },
    );
    this.listSessionsStmt = db.prepare(`
      SELECT s.id, s.client, s.cwd, s.repo, s.started_at, s.first_seen_at, s.last_seen_at, s.meta, s.title, s.summary,
             COUNT(r.id) AS request_count,
             COALESCE(SUM(m.input_tokens), 0) + COALESCE(SUM(m.cached_input_tokens), 0) AS input_tokens,
             COALESCE(SUM(m.cached_input_tokens), 0) AS cached_input_tokens,
             COALESCE(SUM(m.output_tokens), 0) AS output_tokens,
             COALESCE(SUM(m.cost), 0) AS cost,
             COALESCE(SUM(m.tool_call_count), 0) AS tool_calls,
             GROUP_CONCAT(DISTINCT r.provider) AS providers
      FROM sessions s
      LEFT JOIN requests r ON r.session_id = s.id
      LEFT JOIN metrics m ON m.request_id = r.id
      GROUP BY s.id
      ORDER BY s.last_seen_at DESC
    `);
    this.getSessionStmt = db.prepare(`SELECT * FROM sessions WHERE id = ?`);
    this.getSessionRequestsStmt = db.prepare(`
      SELECT r.id, r.provider, r.method, r.path, r.status, r.latency_ms,
             r.started_at, r.ended_at, r.request_bytes, r.response_bytes, r.error,
             r.keep_alive,
             m.format, m.model, m.input_tokens, m.output_tokens, m.stop_reason,
             m.cost, m.cost_source, m.tool_call_count, m.cached_input_tokens,
             m.cache_creation_input_tokens, m.kind
      FROM requests r
      LEFT JOIN metrics m ON m.request_id = r.id
      WHERE r.session_id = ?
      ORDER BY r.started_at
    `);
    this.getRequestStmt = db.prepare(`
      SELECT r.id, r.session_id, r.provider, r.method, r.path, r.trace_file,
             r.started_at, r.ended_at, r.status, r.latency_ms,
             r.request_bytes, r.response_bytes, r.error, r.keep_alive,
             m.format, m.model, m.input_tokens, m.output_tokens, m.stop_reason,
             m.streaming, m.tool_call_count, m.cost, m.cost_source, m.parsed_at,
             m.message_count, m.system_tokens, m.tools_defined, m.tools_tokens,
             m.cached_input_tokens, m.cache_creation_input_tokens, m.kind
      FROM requests r
      LEFT JOIN metrics m ON m.request_id = r.id
      WHERE r.id = ?
    `);
    this.getToolCallsStmt = db.prepare(
      `SELECT ordinal, name, arguments, tool_id, result_bytes, result_tokens, error FROM tool_calls WHERE request_id = ? ORDER BY ordinal`,
    );
    this.statsStmt = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM sessions) AS sessions,
        (SELECT COUNT(*) FROM requests) AS requests,
        COALESCE((SELECT SUM(input_tokens) FROM metrics), 0) + COALESCE((SELECT SUM(cached_input_tokens) FROM metrics), 0) AS input_tokens,
        COALESCE((SELECT SUM(cached_input_tokens) FROM metrics), 0) AS cached_input_tokens,
        COALESCE((SELECT SUM(output_tokens) FROM metrics), 0) AS output_tokens,
        COALESCE((SELECT SUM(cost) FROM metrics), 0) AS cost,
        COALESCE((SELECT SUM(cache_creation_input_tokens) FROM metrics), 0) AS cache_creation_tokens
    `);
    this.kindBreakdownStmt = db.prepare(`
      SELECT COALESCE(kind, 'unknown') AS kind,
             COUNT(*) AS requests,
             COALESCE(SUM(input_tokens), 0) + COALESCE(SUM(cached_input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cost), 0) AS cost
      FROM metrics
      GROUP BY COALESCE(kind, 'unknown')
      ORDER BY cost DESC
    `);
    this.toolUsageGlobalStmt = db.prepare(`
      SELECT name, COUNT(*) AS count,
             COALESCE(SUM(result_tokens), 0) AS result_tokens,
             COALESCE(SUM(CASE WHEN error = 'error' OR error = 'timeout' THEN 1 ELSE 0 END), 0) AS error_count
      FROM tool_calls
      GROUP BY name ORDER BY count DESC, name
    `);
    this.toolUsageSessionStmt = db.prepare(`
      SELECT tc.name, COUNT(*) AS count,
             COALESCE(SUM(tc.result_tokens), 0) AS result_tokens,
             COALESCE(SUM(CASE WHEN tc.error = 'error' OR tc.error = 'timeout' THEN 1 ELSE 0 END), 0) AS error_count
      FROM tool_calls tc JOIN requests r ON r.id = tc.request_id
      WHERE r.session_id = ?
      GROUP BY tc.name ORDER BY count DESC, tc.name
    `);
    this.repeatedToolCallsStmt = db.prepare(`
      SELECT tc.name, tc.arguments, COUNT(*) AS count
      FROM tool_calls tc JOIN requests r ON r.id = tc.request_id
      WHERE r.session_id = ?
      GROUP BY tc.name, tc.arguments
      HAVING count > 1
      ORDER BY count DESC, tc.name
      LIMIT 50
    `);
    this.contextGrowthStmt = db.prepare(`
      SELECT r.id, r.started_at, m.input_tokens, m.output_tokens,
             m.cached_input_tokens, m.cache_creation_input_tokens
      FROM requests r LEFT JOIN metrics m ON m.request_id = r.id
      WHERE r.session_id = ?
      ORDER BY r.started_at
    `);
    this.sessionContextStmt = db.prepare(`
      SELECT COUNT(m.request_id) AS requests,
             COALESCE(SUM(m.system_tokens), 0) AS system_tokens_total,
             COALESCE(SUM(m.tools_tokens), 0) AS tools_tokens_total,
             COALESCE(SUM(m.input_tokens), 0) AS input_tokens_total,
             COALESCE(SUM(m.cached_input_tokens), 0) AS cached_input_tokens_total
      FROM requests r JOIN metrics m ON m.request_id = r.id
      WHERE r.session_id = ?
    `);
    this.sessionToolCallsStmt = db.prepare(`
      SELECT tc.request_id, tc.ordinal, tc.name, tc.arguments, tc.result_tokens,
             r.started_at
      FROM tool_calls tc
      JOIN requests r ON r.id = tc.request_id
      WHERE r.session_id = ?
      ORDER BY r.started_at, tc.ordinal
    `);
    this.modelSummariesStmt = db.prepare(`
      SELECT COALESCE(m.model, 'unknown') AS model,
             r.provider,
             COUNT(*) AS request_count,
             COUNT(DISTINCT r.session_id) AS session_count,
             COALESCE(SUM(m.input_tokens), 0) AS input_tokens,
             COALESCE(SUM(m.cached_input_tokens), 0) AS cached_input_tokens,
             COALESCE(SUM(m.cache_creation_input_tokens), 0) AS cache_creation_tokens,
             COALESCE(SUM(m.output_tokens), 0) AS output_tokens,
             COALESCE(SUM(m.cost), 0) AS cost,
             COALESCE(SUM(m.tool_call_count), 0) AS tool_calls
      FROM metrics m
      JOIN requests r ON r.id = m.request_id
      GROUP BY m.model, r.provider
      ORDER BY cost DESC
    `);
    this.latencyByModelStmt = db.prepare(`
      SELECT model, latency_ms
      FROM (
        SELECT m.model, r.latency_ms,
               NTILE(100) OVER (PARTITION BY m.model ORDER BY r.latency_ms) AS percentile
        FROM requests r
        JOIN metrics m ON m.request_id = r.id
        WHERE r.latency_ms IS NOT NULL AND r.latency_ms > 0
      ) WHERE percentile IN (50, 95, 99)
    `);
    this.latencyByKindStmt = db.prepare(`
      SELECT kind, latency_ms
      FROM (
        SELECT COALESCE(m.kind, 'unknown') AS kind, r.latency_ms,
               NTILE(100) OVER (PARTITION BY COALESCE(m.kind, 'unknown') ORDER BY r.latency_ms) AS percentile
        FROM requests r
        JOIN metrics m ON m.request_id = r.id
        WHERE r.latency_ms IS NOT NULL AND r.latency_ms > 0
      ) WHERE percentile IN (50, 95, 99)
    `);
    this.trendStmt = db.prepare(`
      SELECT DATE(r.started_at) AS date,
             COALESCE(SUM(m.cached_input_tokens), 0) AS cached_tokens,
             COALESCE(SUM(COALESCE(m.input_tokens, 0) + COALESCE(m.cached_input_tokens, 0)), 0) AS total_tokens,
             COALESCE(SUM(m.cost), 0) AS cost,
             COUNT(*) AS requests
      FROM requests r
      JOIN metrics m ON m.request_id = r.id
      WHERE r.started_at >= datetime('now', @days)
      GROUP BY DATE(r.started_at)
      ORDER BY date
    `);
  }

  upsertSession(info: SessionInfo): void {
    this.upsertSessionStmt.run({
      id: info.id,
      client: info.client ?? null,
      cwd: info.cwd ?? null,
      repo: info.repo ?? null,
      started_at: info.startedAt ?? null,
      meta:
        info.meta && Object.keys(info.meta).length > 0
          ? JSON.stringify(info.meta)
          : null,
      now: new Date().toISOString(),
    });
  }

  insertRequest(row: RequestRow): void {
    this.insertRequestStmt.run({
      id: row.id,
      session_id: row.sessionId,
      provider: row.provider,
      method: row.method,
      path: row.path,
      trace_file: row.traceFile,
      started_at: row.startedAt,
      keep_alive: row.keepAlive ?? 0,
    });
  }

  finishRequest(id: string, finish: RequestFinish): void {
    this.finishRequestStmt.run({
      id,
      status: finish.status,
      latency_ms: finish.latencyMs,
      request_bytes: finish.requestBytes,
      response_bytes: finish.responseBytes,
      ended_at: finish.endedAt,
      error: finish.error,
    });
  }

  requestsToParse(
    all: boolean,
    maxAttempts: number = PARSE_MAX_ATTEMPTS,
  ): ParseTarget[] {
    if (all) return this.allTargetsStmt.all() as ParseTarget[];
    return this.pendingTargetsStmt.all({
      maxAttempts,
    }) as ParseTarget[];
  }

  // Records a failed parse attempt and returns the new attempt count, so the
  // caller can tell a transient miss from a request it should stop retrying.
  markParseFailure(requestId: string, error: string): number {
    const row = this.markParseFailureStmt.get({
      id: requestId,
      error,
    }) as { parse_attempts: number } | undefined;
    return row?.parse_attempts ?? 0;
  }

  clearParseFailure(requestId: string): void {
    this.clearParseFailureStmt.run(requestId);
  }

  searchIndexTargets(): SearchIndexTarget[] {
    return this.searchIndexTargetsStmt.all() as SearchIndexTarget[];
  }

  upsertMetrics(row: MetricsRow): void {
    this.upsertMetricsStmt.run({
      request_id: row.requestId,
      format: row.format,
      model: row.model,
      input_tokens: row.inputTokens,
      output_tokens: row.outputTokens,
      stop_reason: row.stopReason,
      streaming: row.streaming,
      tool_call_count: row.toolCallCount,
      cost: row.cost,
      cost_source: row.costSource,
      parsed_at: row.parsedAt,
      message_count: row.messageCount,
      system_tokens: row.systemTokens,
      tools_defined: row.toolsDefined,
      tools_tokens: row.toolsTokens,
      cached_input_tokens: row.cachedInputTokens,
      cache_creation_input_tokens: row.cacheCreationTokens,
      kind: row.kind,
    });
  }

  replaceToolCalls(requestId: string, calls: readonly ToolCallInput[]): void {
    this.replaceToolCallsTxn(requestId, calls);
  }

  recordToolResult(
    toolId: string,
    bytes: number,
    tokens: number,
    error: ToolError = "unknown",
  ): void {
    this.recordToolResultStmt.run({ tool_id: toolId, bytes, tokens, error });
  }

  listSessions(): SessionSummary[] {
    const rows = this.listSessionsStmt.all() as Array<
      Omit<SessionSummary, "meta" | "providers"> & {
        meta: string | null;
        providers: string | null;
      }
    >;
    return rows.map((row) => ({
      ...row,
      meta: parseMeta(row.meta),
      providers: row.providers ? row.providers.split(",") : [],
    }));
  }

  getSession(id: string): SessionDetail | undefined {
    const raw = this.getSessionStmt.get(id) as
      (Omit<SessionRow, "meta"> & { meta: string | null }) | undefined;
    if (!raw) return undefined;
    const session: SessionRow = { ...raw, meta: parseMeta(raw.meta) };
    const requests = this.getSessionRequestsStmt.all(id) as SessionRequest[];
    const analysis: SessionAnalysis = {
      toolUsage: this.toolUsageSessionStmt.all(id) as ToolUsage[],
      repeated: this.repeatedToolCallsStmt.all(id) as RepeatedToolCall[],
      growth: this.contextGrowthStmt.all(id) as GrowthPoint[],
      context: this.sessionContextStmt.get(id) as SessionContext,
      commands: commandBreakdown(this.bashToolCalls(id)),
    };
    return {
      session,
      requests,
      analysis,
    };
  }

  // Lean single-session lookup (no analysis queries). Used to rehydrate the
  // in-memory registry on a miss after a prune or restart.
  getSessionRow(id: string): SessionRow | undefined {
    const raw = this.getSessionStmt.get(id) as
      (Omit<SessionRow, "meta"> & { meta: string | null }) | undefined;
    if (!raw) return undefined;
    return { ...raw, meta: parseMeta(raw.meta) };
  }

  globalToolUsage(): ToolUsage[] {
    return this.toolUsageGlobalStmt.all() as ToolUsage[];
  }

  // Merge a patch into an existing session's meta (used to tag a session with,
  // e.g., a benchmark verify result after the run finishes). Returns false if
  // no such session exists.
  updateSessionMeta(id: string, patch: Record<string, string>): boolean {
    const row = this.getSessionStmt.get(id) as
      { meta: string | null } | undefined;
    if (!row) return false;
    const merged = { ...(parseMeta(row.meta) ?? {}), ...patch };
    this.db
      .prepare("UPDATE sessions SET meta = ? WHERE id = ?")
      .run(JSON.stringify(merged), id);
    return true;
  }

  updateSessionTitle(id: string, title: string): boolean {
    const row = this.getSessionStmt.get(id) as { id: string } | undefined;
    if (!row) return false;
    this.db
      .prepare("UPDATE sessions SET title = ? WHERE id = ?")
      .run(title, id);
    return true;
  }

  updateSessionSummary(id: string, summary: string): boolean {
    const row = this.getSessionStmt.get(id) as { id: string } | undefined;
    if (!row) return false;
    this.db
      .prepare("UPDATE sessions SET summary = ? WHERE id = ?")
      .run(summary, id);
    return true;
  }

  /** Fill in location for a session that arrived without a launcher (the
   * parser recovers the cwd from the system prompt). COALESCE keeps a value set
   * by `aap run` and makes repeated backfills harmless. Returns false when the
   * session is unknown. */
  backfillSessionLocation(
    id: string,
    cwd: string,
    repo: string | null,
  ): boolean {
    const row = this.getSessionStmt.get(id) as { id: string } | undefined;
    if (!row) return false;
    this.db
      .prepare(
        "UPDATE sessions SET cwd = COALESCE(cwd, ?), repo = COALESCE(repo, ?) WHERE id = ?",
      )
      .run(cwd, repo, id);
    return true;
  }

  sessionIdsByMeta(key: string, value: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT id FROM sessions WHERE json_extract(meta, '$.' || ?) = ?",
      )
      .all(key, value) as { id: string }[];
    return rows.map((r) => r.id);
  }

  resolveSessionId(prefix: string): string | undefined {
    const rows = this.db
      .prepare("SELECT id FROM sessions WHERE id = ? OR id LIKE ? LIMIT 2")
      .all(prefix, `${prefix}%`) as { id: string }[];
    const exact = rows.find((r) => r.id === prefix);
    if (exact) return exact.id;
    return rows.length === 1 ? rows[0]?.id : undefined;
  }

  bashToolCalls(
    sessionId?: string,
  ): Array<{ arguments: string | null; result_tokens: number | null }> {
    const filter = "lower(tc.name) IN ('bash', 'shell', 'sh')";
    if (sessionId) {
      return this.db
        .prepare(
          `SELECT tc.arguments, tc.result_tokens FROM tool_calls tc
           JOIN requests r ON r.id = tc.request_id
           WHERE ${filter} AND r.session_id = ?`,
        )
        .all(sessionId) as Array<{
        arguments: string | null;
        result_tokens: number | null;
      }>;
    }
    return this.db
      .prepare(
        `SELECT tc.arguments, tc.result_tokens FROM tool_calls tc WHERE ${filter}`,
      )
      .all() as Array<{
      arguments: string | null;
      result_tokens: number | null;
    }>;
  }

  sessionToolCalls(sessionId: string): SessionToolCall[] {
    return this.sessionToolCallsStmt.all(sessionId) as SessionToolCall[];
  }

  requestTimestamps(): Array<{
    session_id: string;
    started_at: string;
    cache_creation_tokens: number;
  }> {
    return this.db
      .prepare(
        `SELECT r.session_id, r.started_at,
                COALESCE(m.cache_creation_input_tokens, 0) AS cache_creation_tokens
         FROM requests r
         LEFT JOIN metrics m ON m.request_id = r.id
         WHERE r.started_at IS NOT NULL AND r.keep_alive = 0
         ORDER BY r.session_id, r.started_at`,
      )
      .all() as Array<{
      session_id: string;
      started_at: string;
      cache_creation_tokens: number;
    }>;
  }

  projects(): Array<{
    cwd: string;
    repo: string | null;
    session_count: number;
    total_cost: number;
    total_tokens: number;
  }> {
    return this.db
      .prepare(
        `SELECT COALESCE(s.cwd, '') AS cwd,
                s.repo,
                COUNT(DISTINCT s.id) AS session_count,
                COALESCE(SUM(m.cost), 0) AS total_cost,
                COALESCE(SUM(m.input_tokens + m.output_tokens), 0) AS total_tokens
         FROM sessions s
         LEFT JOIN requests r ON r.session_id = s.id
         LEFT JOIN metrics m ON m.request_id = r.id
         WHERE s.last_seen_at IS NOT NULL
         GROUP BY s.cwd, s.repo
         HAVING session_count > 0
         ORDER BY total_cost DESC`,
      )
      .all() as Array<{
      cwd: string;
      repo: string | null;
      session_count: number;
      total_cost: number;
      total_tokens: number;
    }>;
  }

  sessionTimeline(
    days?: number,
  ): Array<{ date: string; sessions: number; requests: number; cost: number }> {
    const limit =
      days !== undefined
        ? `AND s.started_at >= datetime('now', '-${days} days')`
        : "";
    return this.db
      .prepare(
        `SELECT DATE(s.started_at) AS date,
                COUNT(DISTINCT s.id) AS sessions,
                COUNT(DISTINCT r.id) AS requests,
                COALESCE(SUM(m.cost), 0) AS cost
         FROM sessions s
         LEFT JOIN requests r ON r.session_id = s.id
         LEFT JOIN metrics m ON m.request_id = r.id
         WHERE s.started_at IS NOT NULL ${limit}
         GROUP BY DATE(s.started_at)
         ORDER BY date DESC`,
      )
      .all() as Array<{
      date: string;
      sessions: number;
      requests: number;
      cost: number;
    }>;
  }

  sessionLengths(): Array<{
    session_id: string;
    cwd: string;
    request_count: number;
    cost: number;
    input_tokens: number;
  }> {
    return this.db
      .prepare(
        `SELECT s.id AS session_id,
                COALESCE(s.cwd, '') AS cwd,
                COUNT(r.id) AS request_count,
                COALESCE(SUM(m.cost), 0) AS cost,
                COALESCE(SUM(m.input_tokens), 0) + COALESCE(SUM(m.output_tokens), 0) AS input_tokens
         FROM sessions s
         LEFT JOIN requests r ON r.session_id = s.id
         LEFT JOIN metrics m ON m.request_id = r.id
         WHERE r.id IS NOT NULL
         GROUP BY s.id
         ORDER BY request_count DESC`,
      )
      .all() as Array<{
      session_id: string;
      cwd: string;
      request_count: number;
      cost: number;
      input_tokens: number;
    }>;
  }

  modelSummaries(): ModelSummary[] {
    const rows = this.modelSummariesStmt.all() as Omit<
      ModelSummary,
      "latency_p50" | "latency_p95" | "cache_hit_rate"
    >[];
    const latencyByModel = this.latencyPercentilesByModel();
    return rows.map((row) => {
      const modelKey = row.model;
      const lat = latencyByModel.get(modelKey);
      const total = row.input_tokens + row.cached_input_tokens;
      return {
        ...row,
        latency_p50: lat?.p50 ?? null,
        latency_p95: lat?.p95 ?? null,
        cache_hit_rate: total > 0 ? row.cached_input_tokens / total : 0,
      };
    });
  }

  /** Per-model cost coverage. `unpriced` counts parsed requests whose cost is
   * still NULL, which is exactly what `aap pricing check` should explain.
   * Pass `{ since }` to restrict to requests started after an ISO timestamp. */
  modelCostStatus(opts: { since?: string } = {}): ModelCostStatus[] {
    const where = opts.since ? "WHERE r.started_at >= @since" : "";
    return this.db
      .prepare(
        `SELECT COALESCE(m.model, '(unknown)') AS model,
                COUNT(*) AS requests,
                SUM(CASE WHEN m.cost IS NULL THEN 1 ELSE 0 END) AS unpriced,
                COALESCE(SUM(m.cost), 0) AS cost
         FROM metrics m
         LEFT JOIN requests r ON r.id = m.request_id
         ${where}
         GROUP BY m.model
         ORDER BY requests DESC, model ASC`,
      )
      .all(opts.since ? { since: opts.since } : {}) as ModelCostStatus[];
  }

  /**
   * Aggregate comparison across models, harnesses, providers, projects or a
   * session tag. Per-request metrics are summed; per-session cost is the sum of
   * its requests, so groups with different session lengths stay comparable via
   * cost/request and tokens/request (computed by the caller/renderer).
   */
  groupedComparison(
    dimension: ComparisonDimension,
    opts: { since?: string; project?: string } = {},
  ): ComparisonGroup[] {
    const expr = comparisonDimensionExpr(dimension);
    const where = ["r.ended_at IS NOT NULL"];
    const params: string[] = [];
    if (opts.since) {
      where.push("r.started_at >= ?");
      params.push(opts.since);
    }
    if (opts.project) {
      where.push("s.cwd LIKE '%' || ? || '%'");
      params.push(opts.project);
    }
    const whereSql = where.join(" AND ");

    const rows = this.db
      .prepare(
        `SELECT ${expr} AS label,
                COUNT(DISTINCT r.session_id) AS sessions,
                COUNT(*) AS requests,
                COALESCE(SUM(m.input_tokens), 0) AS input_tokens,
                COALESCE(SUM(m.cached_input_tokens), 0) AS cached_input_tokens,
                COALESCE(SUM(m.output_tokens), 0) AS output_tokens,
                COALESCE(SUM(m.cost), 0) AS cost,
                COALESCE(SUM(m.tool_call_count), 0) AS tool_calls,
                SUM(CASE WHEN r.status >= 400 OR r.error IS NOT NULL THEN 1 ELSE 0 END) AS errors,
                AVG(r.latency_ms) AS avg_latency_ms,
                GROUP_CONCAT(DISTINCT m.model) AS models
         FROM requests r
         JOIN sessions s ON s.id = r.session_id
         LEFT JOIN metrics m ON m.request_id = r.id
         WHERE ${whereSql}
         GROUP BY label
         ORDER BY cost DESC, requests DESC`,
      )
      .all(...params) as Array<{
      label: string;
      sessions: number;
      requests: number;
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
      cost: number;
      tool_calls: number;
      errors: number;
      avg_latency_ms: number | null;
      models: string | null;
    }>;

    // Tool-result tokens come from a separate table; joining it into the main
    // aggregate would multiply request rows (one row per tool call).
    const resultRows = this.db
      .prepare(
        `SELECT ${expr} AS label,
                COALESCE(SUM(tc.result_tokens), 0) AS result_tokens
         FROM tool_calls tc
         JOIN requests r ON r.id = tc.request_id
         JOIN sessions s ON s.id = r.session_id
         LEFT JOIN metrics m ON m.request_id = r.id
         WHERE ${whereSql}
         GROUP BY label`,
      )
      .all(...params) as Array<{ label: string; result_tokens: number }>;
    const resultByLabel = new Map(
      resultRows.map((row) => [row.label, row.result_tokens]),
    );

    return rows.map((row) => ({
      label: row.label,
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      outputTokens: row.output_tokens,
      cost: row.cost,
      toolCalls: row.tool_calls,
      resultTokens: resultByLabel.get(row.label) ?? 0,
      errors: row.errors,
      avgLatencyMs: row.avg_latency_ms,
      models: row.models ? row.models.split(",").filter(Boolean) : [],
    }));
  }

  private latencyPercentilesByModel(): Map<
    string,
    { p50: number | null; p95: number | null }
  > {
    const rows = this.latencyByModelStmt.all() as Array<{
      model: string;
      latency_ms: number;
    }>;
    const map = new Map<string, { p50: number | null; p95: number | null }>();
    for (const row of rows) {
      const entry = map.get(row.model) ?? { p50: null, p95: null };
      map.set(row.model, entry);
    }
    // NTILE(100) gives each row a percentile 1-100 where 50 = median.
    // We need to extract the actual value at the bucket boundary.
    const groups = new Map<string, number[]>();
    for (const row of rows) {
      const list = groups.get(row.model) ?? [];
      list.push(row.latency_ms);
      groups.set(row.model, list);
    }
    for (const [model, lats] of groups) {
      lats.sort((a, b) => a - b);
      map.set(model, {
        p50: percentileValue(lats, 50),
        p95: percentileValue(lats, 95),
      });
    }
    return map;
  }

  latencyStats(): {
    byModel: Map<string, LatencyStats>;
    byKind: Map<string, LatencyStats>;
  } {
    const byModel = this.computeLatencyGroup(
      this.latencyByModelStmt.all() as Array<{
        model: string;
        latency_ms: number;
      }>,
      "model",
    );
    const byKind = this.computeLatencyGroup(
      this.latencyByKindStmt.all() as Array<{
        kind: string;
        latency_ms: number;
      }>,
      "kind",
    );
    return { byModel, byKind };
  }

  private computeLatencyGroup<T extends Record<string, unknown>>(
    rows: T[],
    key: string,
  ): Map<string, LatencyStats> {
    const groups = new Map<string, number[]>();
    for (const row of rows) {
      const name = String(row[key] ?? "unknown");
      const list = groups.get(name) ?? [];
      const l = Number(row.latency_ms);
      if (!Number.isNaN(l)) list.push(l);
      groups.set(name, list);
    }
    const result = new Map<string, LatencyStats>();
    for (const [name, lats] of groups) {
      lats.sort((a, b) => a - b);
      result.set(name, {
        p50: percentileValue(lats, 50),
        p95: percentileValue(lats, 95),
        p99: percentileValue(lats, 99),
        count: lats.length,
      });
    }
    return result;
  }

  trend(days = 30): TrendPoint[] {
    const rows = this.trendStmt.all({ days: `-${days} days` }) as Array<{
      date: string;
      cached_tokens: number;
      total_tokens: number;
      cost: number;
      requests: number;
    }>;
    return rows.map((row) => ({
      ...row,
      cache_hit_rate:
        row.total_tokens > 0 ? row.cached_tokens / row.total_tokens : 0,
    }));
  }

  toolErrorRates(): Array<{
    name: string;
    count: number;
    error_count: number;
    error_rate: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT name, COUNT(*) AS count,
                COALESCE(SUM(CASE WHEN error = 'error' OR error = 'timeout' THEN 1 ELSE 0 END), 0) AS error_count
         FROM tool_calls
         WHERE result_bytes IS NOT NULL
         GROUP BY name
         HAVING count >= 5
         ORDER BY error_count DESC, name`,
      )
      .all() as Array<{ name: string; count: number; error_count: number }>;
    return rows.map((row) => ({
      ...row,
      error_rate: row.count > 0 ? row.error_count / row.count : 0,
    }));
  }

  deleteSession(id: string): void {
    const txn = this.db.transaction((sid: string) => {
      this.db
        .prepare(
          "DELETE FROM tool_calls WHERE request_id IN (SELECT id FROM requests WHERE session_id = ?)",
        )
        .run(sid);
      this.db
        .prepare(
          "DELETE FROM metrics WHERE request_id IN (SELECT id FROM requests WHERE session_id = ?)",
        )
        .run(sid);
      this.db.prepare("DELETE FROM requests WHERE session_id = ?").run(sid);
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sid);
    });
    txn(id);
  }

  getSessionTraceFiles(sessionId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT trace_file FROM requests WHERE session_id = ? AND trace_file IS NOT NULL",
      )
      .all(sessionId) as Array<{ trace_file: string }>;
    return rows.map((row) => row.trace_file);
  }

  getRequest(id: string): RequestDetail | undefined {
    const row = this.getRequestStmt.get(id) as
      Omit<RequestDetail, "toolCalls" | "events"> | undefined;
    if (!row) return undefined;
    const toolCalls = this.getToolCallsStmt.all(id) as ToolCall[];
    return { ...row, toolCalls };
  }

  stats(): Stats {
    return this.statsStmt.get() as Stats;
  }

  /** Totals for the local calendar day — what a status line wants. */
  todayTotals(): {
    requests: number;
    tokens: number;
    cached: number;
    cost: number;
  } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(COALESCE(m.input_tokens, 0) + COALESCE(m.cached_input_tokens, 0)), 0) AS tokens,
                COALESCE(SUM(m.cached_input_tokens), 0) AS cached,
                COALESCE(SUM(m.cost), 0) AS cost
         FROM requests r
         JOIN metrics m ON m.request_id = r.id
         WHERE DATE(r.started_at, 'localtime') = DATE('now', 'localtime')`,
      )
      .get() as {
      requests: number;
      tokens: number;
      cached: number;
      cost: number;
    };
  }

  kindBreakdown(): KindBreakdown[] {
    return this.kindBreakdownStmt.all() as KindBreakdown[];
  }

  rawQuery(sql: string, ...params: Array<string | number | null>): unknown[] {
    if (!isReadOnlyQuery(sql)) {
      throw new Error("Only read-only SELECT statements are allowed");
    }
    const stmt = this.db.prepare(sql);
    return stmt.all(...params);
  }

  /** Base tables in the profiler database — what `describe` publishes. */
  listTables(): string[] {
    return this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => (row as { name: string }).name);
  }

  /** Views created by `VIEWS` — one-query answers for the classic tools. */
  listViews(): string[] {
    return this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name",
      )
      .all()
      .map((row) => (row as { name: string }).name);
  }

  tableColumns(name: string): SqliteColumn[] {
    const known = this.db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')",
      )
      .get(name) as { ok: number } | undefined;
    if (!known) throw new Error(`Unknown table or view: ${name}`);
    // PRAGMA takes no bind parameters; the name is validated above, and the
    // quoting keeps odd table names from breaking out.
    return this.db
      .prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`)
      .all() as SqliteColumn[];
  }

  recentSessions(limit = 100): Array<{
    id: string;
    client: string | null;
    cwd: string | null;
    repo: string | null;
    started_at: string | null;
    meta: string | null;
  }> {
    return this.db
      .prepare(
        "SELECT id, client, cwd, repo, started_at, meta FROM sessions ORDER BY last_seen_at DESC LIMIT ?",
      )
      .all(limit) as Array<{
      id: string;
      client: string | null;
      cwd: string | null;
      repo: string | null;
      started_at: string | null;
      meta: string | null;
    }>;
  }

  close(): void {
    this.db.close();
  }
}

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mode only applies at creation; repair data dirs created by older versions.
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Read-only or not owned by us: keep working, doctor will report the mode.
  }
  const db = new Database(join(dir, "aap.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  ensureColumn(db, "tool_calls", "arguments", "TEXT");
  ensureColumn(db, "tool_calls", "tool_id", "TEXT");
  ensureColumn(db, "tool_calls", "result_bytes", "INTEGER");
  ensureColumn(db, "tool_calls", "result_tokens", "INTEGER");
  ensureColumn(db, "metrics", "message_count", "INTEGER");
  ensureColumn(db, "metrics", "system_tokens", "INTEGER");
  ensureColumn(db, "metrics", "tools_defined", "INTEGER");
  ensureColumn(db, "metrics", "tools_tokens", "INTEGER");
  ensureColumn(db, "metrics", "cached_input_tokens", "INTEGER");
  ensureColumn(db, "metrics", "cache_creation_input_tokens", "INTEGER");
  ensureColumn(db, "metrics", "kind", "TEXT");
  ensureColumn(db, "metrics", "cost_source", "TEXT");
  ensureColumn(db, "requests", "keep_alive", "INTEGER");
  ensureColumn(db, "requests", "parse_attempts", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "requests", "parse_error", "TEXT");
  ensureColumn(db, "sessions", "meta", "TEXT");
  ensureColumn(db, "sessions", "title", "TEXT");
  ensureColumn(db, "sessions", "summary", "TEXT");
  ensureColumn(db, "tool_calls", "error", "TEXT");
  // Indexes on migrated columns must be created after the columns exist,
  // otherwise pre-existing databases fail before ensureColumn can run.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_tool_calls_tool_id ON tool_calls (tool_id)",
  );
  // Views reference migrated columns, so they are created after ensureColumn.
  db.exec(VIEWS);
  return new Store(db);
}

function percentileValue(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))] ?? null;
}

function parseMeta(value: string | null): Record<string, string> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, string>)
      : null;
  } catch {
    return null;
  }
}

// Only these SQL expressions may reach a GROUP BY. The dimension is accepted
// from CLI/API input, so it is an allowlist rather than string interpolation.
function comparisonDimensionExpr(dimension: ComparisonDimension): string {
  switch (dimension) {
    case "model":
      return "COALESCE(m.model, '(unknown)')";
    case "client":
      return "COALESCE(s.client, '(unknown)')";
    case "provider":
      return "COALESCE(r.provider, '(unknown)')";
    case "project":
      return "COALESCE(s.cwd, '(unknown)')";
    case "harness":
      return "COALESCE(json_extract(s.meta, '$.harness'), s.client, '(unknown)')";
    case "kind":
      return "COALESCE(m.kind, '(unknown)')";
  }
  const key = dimension.slice("meta:".length);
  if (!/^[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error(`invalid comparison tag: ${JSON.stringify(key)}`);
  }
  return `COALESCE(json_extract(s.meta, '$.${key}'), '(untagged)')`;
}

// Reject anything that isn't a plain SELECT — protects the raw_sql tool from
// injection via multi-statement strings, ATTACH, or write statements disguised
// with a SELECT prefix (e.g. "SELECT 1; DROP TABLE ...").
// String literals are stripped before keyword matching to avoid false positives
// (e.g. WHERE path LIKE '%DELETE%' is legitimate).
function isReadOnlyQuery(sql: string): boolean {
  const normalized = sql.trim().replace(/\s+/g, " ");
  if (!normalized.toUpperCase().startsWith("SELECT ")) return false;
  if (/;\s*\S/.test(normalized)) return false;
  // Remove string literals so keywords inside quotes don't trigger
  const withoutStrings = normalized.replace(/'[^']*'/g, "''");
  const upper = withoutStrings.toUpperCase();
  const forbidden = [
    "INSERT ",
    "UPDATE ",
    "DELETE ",
    "DROP ",
    "ALTER ",
    "CREATE ",
    "ATTACH ",
    "DETACH ",
    "PRAGMA ",
    "REPLACE ",
  ];
  return !forbidden.some((kw) => upper.includes(kw));
}

export { isReadOnlyQuery as _isReadOnlyQuery };

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
