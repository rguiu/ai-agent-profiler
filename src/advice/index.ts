import {
  analyzeSessionHealth,
  type HealthSeverity,
  type SessionHealth,
} from "../health/index.js";
import type { Store } from "../store/index.js";

export interface AdviceItem {
  id: string;
  severity: HealthSeverity;
  title: string;
  detail: string;
  sessions: string[];
  requestIds: string[];
  occurrences: number;
}

export interface AdviceResult {
  analyzed: number;
  since: string | null;
  items: AdviceItem[];
}

const SEVERITY_RANK: Record<HealthSeverity, number> = {
  error: 0,
  warn: 1,
  info: 2,
  ok: 3,
};

// Human labels for the aggregate view. Individual health issues can have
// numbers in their titles (e.g. "~369,807 excess tokens"), which would make
// every occurrence its own group. Group by rule id and label the class.
const LABELS: Record<string, string> = {
  "rec:high_amplification": "Tool output amplification",
  "rec:repeated_file_read": "Repeated file reads",
  "rec:repeated_tool_call": "Repeated identical tool calls",
  "rec:context_growth": "Context growth",
  "rec:context_duplication": "Static context duplication",
  "rec:inefficient_search": "Shell search → separate reads",
  "rec:ordered_search_read_chain": "Ordered search → read chains",
  "rec:slow_request": "Slow / stalled requests",
  cache_regeneration: "Prompt-cache regenerations",
  cache_gaps: "Cold-cache requests",
  low_cache_hit: "Low cache hit rate",
  request_errors: "Failed or aborted requests",
  missing_model: "Requests with no model id",
  unpriced_requests: "Unpriced requests",
  unknown_format: "Unrecognised response formats",
  missing_usage: "Missing token usage",
  malformed_client: "Malformed client labels",
  tool_errors: "Tool error loops",
};

export function aggregateAdvice(
  entries: Array<{ sessionId: string; health: SessionHealth }>,
): AdviceItem[] {
  const map = new Map<string, AdviceItem>();

  for (const { sessionId, health } of entries) {
    for (const issue of health.issues) {
      const existing = map.get(issue.id);
      if (!existing) {
        map.set(issue.id, {
          id: issue.id,
          severity: issue.severity,
          title: LABELS[issue.id] ?? issue.title,
          detail: issue.detail,
          sessions: [sessionId],
          requestIds: [...(issue.requestIds ?? [])].slice(0, 3),
          occurrences: 1,
        });
        continue;
      }
      existing.occurrences++;
      if (!existing.sessions.includes(sessionId)) {
        existing.sessions.push(sessionId);
      }
      for (const requestId of issue.requestIds ?? []) {
        if (
          existing.requestIds.length < 3 &&
          !existing.requestIds.includes(requestId)
        ) {
          existing.requestIds.push(requestId);
        }
      }
      if (SEVERITY_RANK[issue.severity] < SEVERITY_RANK[existing.severity]) {
        existing.severity = issue.severity;
      }
    }
  }

  return [...map.values()].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      b.sessions.length - a.sessions.length ||
      b.occurrences - a.occurrences,
  );
}

export function buildAdvice(
  store: Store,
  opts: { since?: string; limit?: number } = {},
): AdviceResult {
  const rows = store.listSessions();
  const filtered = opts.since
    ? rows.filter((row) => (row.last_seen_at ?? "") >= opts.since!)
    : rows;

  const entries: Array<{ sessionId: string; health: SessionHealth }> = [];
  for (const row of filtered) {
    const detail = store.getSession(row.id);
    if (!detail) continue;
    entries.push({
      sessionId: row.id,
      health: analyzeSessionHealth(detail),
    });
  }

  const items = aggregateAdvice(entries).slice(0, opts.limit ?? 10);
  return {
    analyzed: entries.length,
    since: opts.since ?? null,
    items,
  };
}
