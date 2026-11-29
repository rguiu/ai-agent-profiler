import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.js";

const dirs: string[] = [];

function tmpStore() {
  const dir = mkdtempSync(join(tmpdir(), "aap-cmp-"));
  dirs.push(dir);
  return { dir, store: openStore(dir) };
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

function seed(
  store: ReturnType<typeof openStore>,
  opts: {
    sessionId: string;
    client: string;
    meta: Record<string, string>;
    requestId: string;
    provider: string;
    model: string;
    input: number;
    cached: number;
    output: number;
    cost: number;
    toolCalls: number;
    resultTokens: number;
    status?: number;
  },
): void {
  store.upsertSession({
    id: opts.sessionId,
    client: opts.client,
    cwd: "/repo",
    repo: null,
    startedAt: "2026-11-01T00:00:00Z",
    meta: opts.meta,
  });
  store.insertRequest({
    id: opts.requestId,
    sessionId: opts.sessionId,
    provider: opts.provider,
    method: "POST",
    path: "/v1/chat/completions",
    traceFile: "",
    startedAt: "2026-11-01T00:00:00Z",
  });
  store.finishRequest(opts.requestId, {
    status: opts.status ?? 200,
    latencyMs: 100,
    requestBytes: 1,
    responseBytes: 1,
    endedAt: "2026-11-01T00:00:01Z",
    error: null,
  });
  store.upsertMetrics({
    requestId: opts.requestId,
    format: "openai",
    model: opts.model,
    inputTokens: opts.input,
    cachedInputTokens: opts.cached,
    cacheCreationTokens: 0,
    outputTokens: opts.output,
    stopReason: "stop",
    streaming: 1,
    toolCallCount: opts.toolCalls,
    cost: opts.cost,
    costSource: "builtin",
    parsedAt: "2026-11-01T00:00:02Z",
    messageCount: 1,
    systemTokens: 0,
    toolsDefined: 0,
    toolsTokens: 0,
    kind: "main",
  });
  store.replaceToolCalls(opts.requestId, [
    { id: `${opts.requestId}-t1`, name: "read", arguments: "{}" },
  ]);
  store.recordToolResult(
    `${opts.requestId}-t1`,
    10,
    opts.resultTokens,
    "success",
  );
}

describe("groupedComparison", () => {
  it("groups by model and sums requests, tokens, cost and tool results", () => {
    const { store } = tmpStore();
    seed(store, {
      sessionId: "s1",
      client: "opencode",
      meta: { harness: "opencode" },
      requestId: "r1",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      input: 100,
      cached: 900,
      output: 50,
      cost: 0.01,
      toolCalls: 2,
      resultTokens: 300,
    });
    seed(store, {
      sessionId: "s2",
      client: "claude",
      meta: { harness: "claude-code" },
      requestId: "r2",
      provider: "anthropic",
      model: "claude-sonnet-4",
      input: 200,
      cached: 0,
      output: 25,
      cost: 0.02,
      toolCalls: 1,
      resultTokens: 100,
      status: 500,
    });
    const groups = store.groupedComparison("model");
    store.close();

    expect(groups.map((g) => g.label).sort()).toEqual([
      "claude-sonnet-4",
      "deepseek-v4-pro",
    ]);
    const ds = groups.find((g) => g.label === "deepseek-v4-pro")!;
    expect(ds.sessions).toBe(1);
    expect(ds.requests).toBe(1);
    expect(ds.inputTokens).toBe(100);
    expect(ds.cachedInputTokens).toBe(900);
    expect(ds.outputTokens).toBe(50);
    expect(ds.cost).toBeCloseTo(0.01);
    expect(ds.toolCalls).toBe(2);
    expect(ds.resultTokens).toBe(300);
    expect(ds.errors).toBe(0);

    const claude = groups.find((g) => g.label === "claude-sonnet-4")!;
    expect(claude.errors).toBe(1);
    expect(claude.avgLatencyMs).toBeCloseTo(100);
  });

  it("groups by harness tag, falling back to client", () => {
    const { store } = tmpStore();
    seed(store, {
      sessionId: "s1",
      client: "opencode",
      meta: { harness: "opencode" },
      requestId: "r1",
      provider: "deepseek",
      model: "m",
      input: 1,
      cached: 0,
      output: 1,
      cost: 0,
      toolCalls: 0,
      resultTokens: 0,
    });
    seed(store, {
      sessionId: "s2",
      client: "claude",
      meta: {},
      requestId: "r2",
      provider: "anthropic",
      model: "m",
      input: 1,
      cached: 0,
      output: 1,
      cost: 0,
      toolCalls: 0,
      resultTokens: 0,
    });
    const groups = store.groupedComparison("harness");
    store.close();
    expect(groups.map((g) => g.label).sort()).toEqual(["claude", "opencode"]);
  });

  it("groups by an arbitrary meta tag and supports filters", () => {
    const { store } = tmpStore();
    seed(store, {
      sessionId: "s1",
      client: "opencode",
      meta: { task: "fix-bug" },
      requestId: "r1",
      provider: "deepseek",
      model: "m",
      input: 1,
      cached: 0,
      output: 1,
      cost: 0,
      toolCalls: 0,
      resultTokens: 0,
    });
    const tagged = store.groupedComparison("meta:task");
    expect(tagged).toHaveLength(1);
    expect(tagged[0]?.label).toBe("fix-bug");
    expect(
      store.groupedComparison("model", {
        since: "2030-01-01T00:00:00Z",
      }),
    ).toEqual([]);
    expect(() => store.groupedComparison("meta:a'b" as never)).toThrow(
      /invalid comparison tag/,
    );
    store.close();
  });
});
