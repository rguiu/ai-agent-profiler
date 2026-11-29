import { recommend } from "../recommend/index.js";
import type { SessionDetail, Store } from "../store/index.js";

export interface SessionSummary {
  id: string;
  client: string | null;
  meta: Record<string, string> | null;
  requests: number;
  inputTokens: number;
  totalInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  cost: number;
  toolCalls: number;
  distinctTools: number;
  resultTokens: number;
  toolsTokens: number;
  wallMs: number;
  recommendations: number;
}

function wallMs(detail: SessionDetail): number {
  const starts = detail.requests
    .map((r) => (r.started_at ? Date.parse(r.started_at) : NaN))
    .filter((t) => !Number.isNaN(t));
  const ends = detail.requests
    .map((r) => (r.ended_at ? Date.parse(r.ended_at) : NaN))
    .filter((t) => !Number.isNaN(t));
  if (starts.length === 0 || ends.length === 0) return 0;
  return Math.max(...ends) - Math.min(...starts);
}

// OpenAI-compatible providers (incl. DeepSeek) report prompt_tokens as the FULL
// input, cached tokens included. Anthropic/Bedrock report input_tokens as the
// uncached remainder, with cache reads counted separately. Normalise both to a
// single convention: inputTokens = true uncached, totalInputTokens = uncached +
// cached — so the comparison table never double-counts the cached portion.
function cachedIsInInput(format: string | null): boolean {
  return format === "openai";
}

export function summarize(detail: SessionDetail): SessionSummary {
  const requests = detail.requests;
  let uncached = 0;
  let cached = 0;
  for (const r of requests) {
    const raw = r.input_tokens ?? 0;
    const cachedTok = r.cached_input_tokens ?? 0;
    cached += cachedTok;
    uncached += cachedIsInInput(r.format) ? Math.max(0, raw - cachedTok) : raw;
  }
  return {
    id: detail.session.id,
    client: detail.session.client,
    meta: detail.session.meta ?? null,
    requests: requests.length,
    inputTokens: uncached,
    totalInputTokens: uncached + cached,
    cachedInputTokens: cached,
    outputTokens: requests.reduce((a, r) => a + (r.output_tokens ?? 0), 0),
    cost: requests.reduce((a, r) => a + (r.cost ?? 0), 0),
    toolCalls: requests.reduce((a, r) => a + (r.tool_call_count ?? 0), 0),
    distinctTools: detail.analysis.toolUsage.length,
    resultTokens: detail.analysis.toolUsage.reduce(
      (a, t) => a + t.result_tokens,
      0,
    ),
    toolsTokens: detail.analysis.context.tools_tokens_total,
    wallMs: wallMs(detail),
    recommendations: recommend(detail).length,
  };
}

export function collectSummaries(
  store: Store,
  ids: string[],
): { summaries: SessionSummary[]; missing: string[] } {
  const summaries: SessionSummary[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const detail = store.getSession(id);
    if (!detail) missing.push(id);
    else summaries.push(summarize(detail));
  }
  return { summaries, missing };
}
