import { describe, expect, it } from "vitest";
import type { SessionDetail, SessionRequest } from "../store/index.js";
import { analyzeSessionHealth, healthStatus } from "./index.js";

function request(overrides: Partial<SessionRequest> = {}): SessionRequest {
  return {
    id: "r1",
    provider: "deepseek",
    method: "POST",
    path: "/v1/chat/completions",
    status: 200,
    latency_ms: 100,
    started_at: "2026-01-01T00:00:00Z",
    ended_at: "2026-01-01T00:00:01Z",
    request_bytes: 10,
    response_bytes: 20,
    error: null,
    format: "openai",
    model: "deepseek-v4-pro",
    input_tokens: 100,
    cached_input_tokens: 900,
    cache_creation_input_tokens: null,
    output_tokens: 50,
    stop_reason: "stop",
    cost: 0.001,
    tool_call_count: 1,
    kind: "main",
    ...overrides,
  };
}

function detail(overrides: {
  requests?: SessionRequest[];
  client?: string;
  toolUsage?: SessionDetail["analysis"]["toolUsage"];
}): SessionDetail {
  const requests = overrides.requests ?? [request()];
  return {
    session: {
      id: "s1",
      client: overrides.client ?? "opencode",
      cwd: "/repo",
      repo: null,
      started_at: "2026-01-01T00:00:00Z",
      first_seen_at: "2026-01-01T00:00:00Z",
      last_seen_at: "2026-01-01T00:00:01Z",
      meta: null,
      title: null,
      summary: null,
    },
    requests,
    analysis: {
      toolUsage: overrides.toolUsage ?? [],
      repeated: [],
      growth: requests.map((r) => ({
        id: r.id,
        started_at: r.started_at,
        input_tokens: r.input_tokens,
        cached_input_tokens: r.cached_input_tokens,
        cache_creation_input_tokens: r.cache_creation_input_tokens,
        output_tokens: r.output_tokens,
      })),
      context: {
        requests: requests.length,
        system_tokens_total: 0,
        tools_tokens_total: 0,
        input_tokens_total: 0,
        cached_input_tokens_total: 0,
      },
      commands: [],
    },
  };
}

describe("analyzeSessionHealth", () => {
  it("reports a healthy session with no issues", () => {
    const result = analyzeSessionHealth(detail({ requests: [request()] }));
    expect(result.status).toBe("healthy");
    expect(result.score).toBe(100);
    expect(result.issues).toEqual([]);
    expect(result.cacheHitRate).toBeCloseTo(0.9);
  });

  it("flags request errors, missing models, cache gaps and malformed clients", () => {
    const result = analyzeSessionHealth(
      detail({
        client: "ope",
        requests: [
          request({
            id: "r1",
            status: 500,
            error: "boom",
            cost: null,
          }),
          request({
            id: "r2",
            input_tokens: 2000,
            cached_input_tokens: 0,
            cost: null,
          }),
          request({
            id: "r3",
            model: null,
            format: "unknown",
            cost: null,
          }),
        ],
      }),
    );
    const ids = result.issues.map((i) => i.id);
    expect(result.status).toBe("critical");
    expect(ids).toContain("request_errors");
    expect(ids).toContain("missing_model");
    expect(ids).toContain("unpriced_requests");
    expect(ids).toContain("cache_gaps");
    expect(ids).toContain("malformed_client");
    expect(result.score).toBeLessThan(100);
    expect(result.errors).toBe(1);
  });

  it("flags tool error loops", () => {
    const result = analyzeSessionHealth(
      detail({
        toolUsage: [
          { name: "bash", count: 4, result_tokens: 1000, error_count: 3 },
        ],
      }),
    );
    expect(result.issues.map((i) => i.id)).toContain("tool_errors");
  });

  it("treats a low score as critical even without an error-severity issue", () => {
    expect(healthStatus(false, true, 39)).toBe("critical");
    expect(healthStatus(false, true, 40)).toBe("warning");
    expect(healthStatus(false, false, 100)).toBe("healthy");
    expect(healthStatus(true, true, 100)).toBe("critical");
  });
});
