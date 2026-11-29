import { detectRegenerations } from "../analyze/index.js";
import { recommend, type Recommendation } from "../recommend/index.js";
import type { SessionDetail, SessionRequest } from "../store/index.js";

export type HealthSeverity = "ok" | "info" | "warn" | "error";

export interface HealthIssue {
  id: string;
  severity: HealthSeverity;
  title: string;
  detail: string;
  /** A few request ids that demonstrate the issue. */
  requestIds?: string[];
}

export interface SessionHealth {
  sessionId: string;
  status: "healthy" | "warning" | "critical";
  /** 0–100; starts at 100 and is reduced by issue severity. */
  score: number;
  requests: number;
  cacheHitRate: number;
  unpriced: number;
  errors: number;
  issues: HealthIssue[];
}

const KNOWN_CLIENTS = new Set([
  "claude",
  "opencode",
  "pi",
  "ollama",
  "ollama-cli",
  "codex",
  "cursor",
]);

function sampleIds(rows: SessionRequest[], limit = 3): string[] {
  return rows.slice(0, limit).map((r) => r.id);
}

function isSuccess(r: SessionRequest): boolean {
  return (r.status ?? 0) < 400 && !r.error;
}

function tokensPresent(r: SessionRequest): boolean {
  return (
    (r.input_tokens ?? 0) > 0 ||
    (r.cached_input_tokens ?? 0) > 0 ||
    (r.output_tokens ?? 0) > 0
  );
}

/** Map issue severities and the penalty score to the user-facing status.
 * A near-zero score is critical even when no single issue is an `error`,
 * otherwise the UI would show a yellow badge on a dying session. */
export function healthStatus(
  hasError: boolean,
  hasWarn: boolean,
  score: number,
): SessionHealth["status"] {
  if (hasError || score < 40) return "critical";
  return hasWarn ? "warning" : "healthy";
}

function recSeverity(rec: Recommendation): HealthSeverity {
  // The recommendation engine uses "high" for optimisation opportunities
  // (amplification, regenerations). Those are warnings, not a broken session.
  // "error" is reserved for request/transport failures and malformed capture.
  if (rec.severity === "high") return "warn";
  if (rec.severity === "warn") return "warn";
  return "info";
}

/**
 * Deterministic session health. This is deliberately rule-based: no model
 * call, no narration, every issue points at request ids the user can open.
 *
 * It combines the existing recommendation engine (repeated reads, result
 * amplification, context growth, cache-prefix resets, slow streams) with
 * capture/harness sanity checks that the recommendation engine does not do:
 * unpriced or model-less requests, HTTP/transport errors, missing usage,
 * unknown response formats, low cache use, and malformed client labels.
 */
export function analyzeSessionHealth(detail: SessionDetail): SessionHealth {
  const requests = detail.requests;
  const issues: HealthIssue[] = [];
  const seen = new Set<string>();

  const add = (issue: HealthIssue): void => {
    const key = `${issue.id}:${issue.title}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };

  // ── Existing analysis (avoid duplicating its work) ──────────────────────
  for (const rec of recommend(detail)) {
    // The per-request cache-regeneration issues below are more precise than
    // the aggregate prefix-reset recommendation.
    if (rec.kind === "prefix_cache_reset") continue;
    add({
      id: `rec:${rec.kind}`,
      severity: recSeverity(rec),
      title: rec.title,
      detail: rec.detail,
    });
  }

  // ── Capture / data quality ──────────────────────────────────────────────
  const errored = requests.filter((r) => !isSuccess(r));
  if (errored.length > 0) {
    const statuses = errored
      .map((r) => r.status ?? r.error ?? "?")
      .slice(0, 3)
      .join(", ");
    add({
      id: "request_errors",
      severity: errored.some((r) => (r.status ?? 0) >= 500) ? "error" : "warn",
      title: `${errored.length} request(s) failed or were aborted`,
      detail: `${errored.length} of ${requests.length} requests had an HTTP error, transport error, or abort (${statuses}). These are unmeasured work: tokens may be missing and retries add cost.`,
      requestIds: sampleIds(errored),
    });
  }

  const noModel = requests.filter(
    (r) => isSuccess(r) && tokensPresent(r) && !r.model,
  );
  // Known-model requests that still have no cost; model-less ones are reported
  // separately above and cannot be fixed by a pricing entry.
  const unpriced = requests.filter(
    (r) => r.model && r.cost === null && tokensPresent(r),
  );
  if (noModel.length > 0) {
    add({
      id: "missing_model",
      severity: noModel.length >= 5 ? "warn" : "info",
      title: `${noModel.length} successful request(s) have no model id`,
      detail: `The response used tokens but the parser could not recover a model. Often an unsupported content-encoding, an empty/aborted body, or a non-inference endpoint. Cost cannot be estimated for these.`,
      requestIds: sampleIds(noModel),
    });
  }
  if (unpriced.length > 0) {
    add({
      id: "unpriced_requests",
      severity: "warn",
      title: `${unpriced.length} request(s) have no cost estimate`,
      detail: `Tokens were recorded but no pricing matched. Check \`aap pricing check\` and add a [pricing."<model>"] entry, or enable [cost] builtin.`,
      requestIds: sampleIds(unpriced),
    });
  }

  const unknownFormat = requests.filter(
    (r) => isSuccess(r) && r.format === "unknown",
  );
  if (unknownFormat.length > 0) {
    add({
      id: "unknown_format",
      severity: "warn",
      title: `${unknownFormat.length} response(s) have an unknown format`,
      detail: `The parser could not identify Anthropic/OpenAI/Bedrock/Ollama shape. This usually means a new provider encoding (e.g. zstd), an empty body, or a control-plane request.`,
      requestIds: sampleIds(unknownFormat),
    });
  }

  const missingUsage = requests.filter(
    (r) =>
      isSuccess(r) &&
      r.model !== null &&
      r.input_tokens === null &&
      r.output_tokens === null &&
      (r.response_bytes ?? 0) > 0,
  );
  if (missingUsage.length > 0) {
    add({
      id: "missing_usage",
      severity: "warn",
      title: `${missingUsage.length} request(s) returned no token usage`,
      detail: `The harness or provider omitted the usage block. Streaming requests need \`stream_options.include_usage\`; without it tokens and cost stay null.`,
      requestIds: sampleIds(missingUsage),
    });
  }

  const client = detail.session.client;
  if (client && !KNOWN_CLIENTS.has(client)) {
    add({
      id: "malformed_client",
      severity: "info",
      title: `Unexpected client label "${client}"`,
      detail: `The client label is not one of the known harnesses (${[...KNOWN_CLIENTS].join(", ")}). A truncated or malformed User-Agent will split sessions and comparisons.`,
    });
  }

  // ── Cache ───────────────────────────────────────────────────────────────
  const totalInput =
    requests.reduce((a, r) => a + (r.input_tokens ?? 0), 0) +
    requests.reduce((a, r) => a + (r.cached_input_tokens ?? 0), 0);
  const cached = requests.reduce((a, r) => a + (r.cached_input_tokens ?? 0), 0);
  const cacheHitRate = totalInput > 0 ? cached / totalInput : 0;

  const cold = requests.filter(
    (r) => (r.input_tokens ?? 0) > 1000 && (r.cached_input_tokens ?? 0) === 0,
  );
  if (cold.length > 0) {
    const fresh = cold.reduce((a, r) => a + (r.input_tokens ?? 0), 0);
    add({
      id: "cache_gaps",
      severity: cold.length >= 3 ? "warn" : "info",
      title: `${cold.length} request(s) had no cache reads (~${fresh.toLocaleString()} tokens paid fresh)`,
      detail: `These requests sent more than 1k input tokens but read nothing from the provider cache. Check for idle gaps, a changed prefix (timestamps, reordered tools), or a harness that does not set cache markers.`,
      requestIds: sampleIds(cold),
    });
  }

  if (totalInput > 100_000 && cacheHitRate < 0.5) {
    add({
      id: "low_cache_hit",
      severity: "warn",
      title: `Cache hit rate is only ${Math.round(cacheHitRate * 100)}%`,
      detail: `With ${totalInput.toLocaleString()} input tokens, a low cache hit rate is usually a prefix-stability problem, not a model problem. Check the cache-regeneration events and the tool/system prompt for volatile bytes.`,
    });
  }

  const regens = detectRegenerations(
    requests.map((r) => ({
      id: r.id,
      startedAt: r.started_at,
      inputTokens: r.input_tokens,
      cachedInputTokens: r.cached_input_tokens,
      cacheCreationInputTokens: r.cache_creation_input_tokens,
      outputTokens: r.output_tokens,
    })),
  );
  const regenEntries = [...regens.entries()];
  if (regenEntries.length > 0) {
    const totalExcess = regenEntries.reduce(
      (a, [, regen]) => a + regen.excessTokens,
      0,
    );
    const worst = regenEntries.reduce((a, b) =>
      b[1].excessTokens > a[1].excessTokens ? b : a,
    );
    add({
      id: "cache_regeneration",
      severity: "warn",
      title: `${regenEntries.length} cache regeneration(s) (~${totalExcess.toLocaleString()} excess tokens)`,
      detail: `Worst: ${worst[1].reason ?? "the provider recomputed a prefix it should have served from cache"}. Grouped here so one bad prefix does not flood the issue list.`,
      requestIds: regenEntries.slice(0, 3).map(([id]) => id),
    });
  }

  // ── Tool health ─────────────────────────────────────────────────────────
  const toolErrors = detail.analysis.toolUsage
    .filter((t) => t.error_count > 0)
    .sort((a, b) => b.error_count - a.error_count);
  if (toolErrors.length > 0) {
    const top = toolErrors[0]!;
    const total = toolErrors.reduce((a, t) => a + t.error_count, 0);
    add({
      id: "tool_errors",
      severity: total >= 5 ? "warn" : "info",
      title: `${total} tool call(s) returned an error (mostly ${top.name})`,
      detail: `Tool failures are retried and re-enter context. ${top.name} had ${top.error_count} error(s) across ${top.count} call(s). Show exit codes/stderr and bound the output instead of retrying the same shape.`,
    });
  }

  // ── Status / score ──────────────────────────────────────────────────────
  const hasError = issues.some((i) => i.severity === "error");
  const hasWarn = issues.some((i) => i.severity === "warn");
  const penalty = [...new Set(issues.map((issue) => issue.id))].reduce(
    (a, id) => {
      const issue = issues.find((i) => i.id === id)!;
      if (issue.severity === "error") return a + 20;
      if (issue.severity === "warn") return a + 4;
      if (issue.severity === "info") return a + 1;
      return a;
    },
    0,
  );
  const score = Math.max(0, 100 - penalty);

  return {
    sessionId: detail.session.id,
    status: healthStatus(hasError, hasWarn, score),
    score,
    requests: requests.length,
    cacheHitRate,
    unpriced: unpriced.length,
    errors: errored.length,
    issues,
  };
}
