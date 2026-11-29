import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runParse } from "../parse/index.js";
import { openStore, type SessionRequest } from "../store/index.js";
import {
  buildSnapshot,
  humanAge,
  parseTopArgs,
  renderTop,
  top,
  type TopSnapshot,
} from "./top.js";

const tempDirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-top-"));
  tempDirs.push(dir);
  return dir;
}

function request(overrides: Partial<SessionRequest> = {}): SessionRequest {
  return {
    id: "r1",
    provider: "anthropic",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    latency_ms: 1200,
    started_at: "2026-11-29T10:00:00.000Z",
    ended_at: "2026-11-29T10:00:01.200Z",
    request_bytes: 100,
    response_bytes: 200,
    error: null,
    format: "anthropic",
    model: "claude-sonnet-4-5",
    input_tokens: 3000,
    cached_input_tokens: 9000,
    cache_creation_input_tokens: 0,
    output_tokens: 400,
    stop_reason: "end_turn",
    cost: 0.0123,
    tool_call_count: 2,
    kind: "main",
    ...overrides,
  };
}

function snapshot(overrides: Partial<TopSnapshot> = {}): TopSnapshot {
  return {
    sessionId: "demo-checkout-1234",
    title: "Fix the cart total",
    client: "claude-code",
    provider: "anthropic",
    requests: 2,
    inputTokens: 24000,
    cachedInputTokens: 20000,
    outputTokens: 800,
    cost: 0.0234,
    lastActivity: "2026-11-29T10:00:01.200Z",
    tools: [{ name: "Read", count: 3, result_tokens: 2200, error_count: 0 }],
    recent: [request()],
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.AAP_CONFIG;
});

describe("parseTopArgs", () => {
  it("defaults to a 2s live refresh", () => {
    expect(parseTopArgs([])).toEqual({
      once: false,
      json: false,
      sessionId: undefined,
      intervalMs: 2000,
    });
  });

  it("accepts an interval and a session prefix", () => {
    expect(parseTopArgs(["--interval", "500", "--session", "abc"])).toEqual({
      once: false,
      json: false,
      sessionId: "abc",
      intervalMs: 500,
    });
    expect(parseTopArgs(["--interval", "10"]).intervalMs).toBe(2000);
  });
});

describe("humanAge", () => {
  it("rounds to the useful unit", () => {
    expect(humanAge(500)).toBe("now");
    expect(humanAge(12_000)).toBe("12s ago");
    expect(humanAge(5 * 60_000)).toBe("5m ago");
    expect(humanAge(3 * 3_600_000)).toBe("3h ago");
  });
});

describe("renderTop", () => {
  it("explains what to do when nothing was captured", () => {
    const out = renderTop(null);
    expect(out).toContain("nothing captured yet");
    expect(out).toContain("aap route --write");
  });

  it("renders the session summary and recent requests", () => {
    const out = renderTop(snapshot(), Date.parse("2026-11-29T10:00:05.000Z"));
    expect(out).toContain("Fix the cart total");
    expect(out).toContain("$0.0234");
    expect(out).toContain("83% cached");
    expect(out).toContain("Read ×3");
    expect(out).toContain("claude-sonnet-4-5");
    expect(out).toContain("10:00:00");
  });

  it("shows a live/idle marker from the last request", () => {
    const live = renderTop(snapshot(), Date.parse("2026-11-29T10:00:02.000Z"));
    const idle = renderTop(snapshot(), Date.parse("2026-11-29T10:42:00.000Z"));
    expect(live).toContain("● live");
    expect(idle).toContain("42m ago");
  });
});

function seed(dir: string): void {
  const store = openStore(join(dir, "data"));
  store.upsertSession({
    id: "sess-top",
    client: "claude-code",
    startedAt: new Date().toISOString(),
  });
  const traceFile = join(dir, "trace.ndjson");
  const body = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64");
  writeFileSync(
    traceFile,
    [
      { type: "request", headers: {} },
      {
        type: "request_body",
        data: body({
          model: "claude-sonnet-4-5",
          system: "You are a coding agent.",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      { type: "response", status: 200, headers: {} },
      {
        type: "response_body",
        data: body({
          id: "m1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 900, output_tokens: 60 },
        }),
      },
      { type: "end" },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n") + "\n",
  );
  store.insertRequest({
    id: "req-top",
    sessionId: "sess-top",
    provider: "anthropic",
    method: "POST",
    path: "/v1/messages",
    traceFile,
    startedAt: new Date().toISOString(),
  });
  store.finishRequest("req-top", {
    status: 200,
    latencyMs: 500,
    requestBytes: 100,
    responseBytes: 200,
    endedAt: new Date().toISOString(),
    error: null,
  });
  store.close();
}

describe("buildSnapshot", () => {
  it("reads the newest session and its parsed metrics", async () => {
    const dir = tmpDir();
    seed(dir);
    const store = openStore(join(dir, "data"));
    await runParse(store, {}, { all: true });
    const snap = buildSnapshot(store);
    store.close();

    expect(snap?.sessionId).toBe("sess-top");
    expect(snap?.requests).toBe(1);
    expect(snap?.cost).toBeGreaterThan(0);
  });

  it("matches a session prefix", async () => {
    const dir = tmpDir();
    seed(dir);
    const store = openStore(join(dir, "data"));
    await runParse(store, {}, { all: true });
    expect(buildSnapshot(store, "sess-to")?.sessionId).toBe("sess-top");
    expect(buildSnapshot(store, "nope")).toBeNull();
    store.close();
  });
});

describe("aap top --json", () => {
  it("emits one snapshot", async () => {
    const dir = tmpDir();
    seed(dir);
    writeFileSync(
      join(dir, "config.toml"),
      `[storage]\ndir = "${join(dir, "data")}"\n\n[providers.anthropic]\nupstream = "https://api.anthropic.com"\n`,
    );
    process.env.AAP_CONFIG = join(dir, "config.toml");

    const store = openStore(join(dir, "data"));
    await runParse(store, {}, { all: true });
    store.close();

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.join(" "));
    });

    top(["--json"]);

    const payload = JSON.parse(lines.join("\n")) as TopSnapshot;
    expect(payload.sessionId).toBe("sess-top");
    expect(payload.requests).toBe(1);
  });
});
