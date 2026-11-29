import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Recommendation } from "../recommend/index.js";
import { runParse } from "../parse/index.js";
import { openStore, type SessionDetail } from "../store/index.js";
import { renderReport, reportSession } from "./report.js";

const tempDirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-report-"));
  tempDirs.push(dir);
  return dir;
}

function detail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    session: {
      id: "sess-report-1",
      client: "claude-code",
      cwd: "/Users/dev/demo",
      repo: "demo/repo",
      started_at: "2026-11-29T10:00:00.000Z",
      first_seen_at: "2026-11-29T10:00:00.000Z",
      last_seen_at: "2026-11-29T10:05:00.000Z",
      meta: { task: "fix-cart" },
      title: "Fix the cart total",
      summary: null,
    },
    requests: [
      {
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
        input_tokens: 12000,
        cached_input_tokens: 9000,
        cache_creation_input_tokens: 0,
        output_tokens: 400,
        stop_reason: "end_turn",
        cost: 0.0123,
        tool_call_count: 2,
        kind: "main",
      },
    ],
    analysis: {
      toolUsage: [
        { name: "Read", count: 3, result_tokens: 2200, error_count: 0 },
      ],
      repeated: [],
      growth: [
        {
          id: "r1",
          started_at: "2026-11-29T10:00:00.000Z",
          input_tokens: 12000,
          cached_input_tokens: 9000,
          cache_creation_input_tokens: 0,
          output_tokens: 400,
        },
      ],
      context: {
        requests: 1,
        system_tokens_total: 1500,
        tools_tokens_total: 2400,
        input_tokens_total: 12000,
        cached_input_tokens_total: 9000,
      },
      commands: [],
    },
    ...overrides,
  };
}

const RECS: Recommendation[] = [
  {
    kind: "repeated_file_read",
    severity: "warn",
    title: "Read the same file 3×",
    detail: "Reuse the earlier read.",
  },
];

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

describe("renderReport", () => {
  it("is self-contained and renders the session", () => {
    const html = renderReport(detail(), RECS, new Date("2026-11-29T12:00:00Z"));

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Fix the cart total");
    expect(html).toContain("claude-sonnet-4-5");
    expect(html).toContain("$0.0123");
    expect(html).toContain("Read the same file 3×");
    // No external assets of any kind.
    expect(html).not.toMatch(/<link[^>]+href=/i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/src="https?:/i);
    expect(html).not.toMatch(/url\(https?:/i);
  });

  it("escapes untrusted text from a trace", () => {
    const html = renderReport(
      detail({
        session: {
          ...detail().session,
          title: `<script>alert("x")</script>`,
        },
      }),
      [],
      new Date("2026-11-29T12:00:00Z"),
    );

    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });

  it("redacts credentials that leaked into a request", () => {
    const d = detail();
    d.requests[0]!.error =
      "auth failed with sk-ant-api03-abcdefghijklmnopqrstuv";
    const html = renderReport(d, [], new Date("2026-11-29T12:00:00Z"));

    expect(html).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuv");
    expect(html).toContain("[REDACTED]");
  });

  it("handles a session with no requests", () => {
    const empty = detail({
      requests: [],
      analysis: { ...detail().analysis, toolUsage: [] },
    });
    const html = renderReport(empty, [], new Date("2026-11-29T12:00:00Z"));
    expect(html).toContain("No tool calls recorded");
    expect(html).toContain("No issues found");
  });
});

describe("aap report", () => {
  function seedStore(dir: string): void {
    const store = openStore(join(dir, "data"));
    store.upsertSession({
      id: "sess-cli",
      client: "claude-code",
      startedAt: "2026-11-29T10:00:00.000Z",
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
            messages: [{ role: "user", content: "Fix the cart total" }],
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
            content: [{ type: "text", text: "done" }],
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
      id: "req-cli",
      sessionId: "sess-cli",
      provider: "anthropic",
      method: "POST",
      path: "/v1/messages",
      traceFile,
      startedAt: "2026-11-29T10:00:00.000Z",
    });
    store.finishRequest("req-cli", {
      status: 200,
      latencyMs: 800,
      requestBytes: 100,
      responseBytes: 200,
      endedAt: "2026-11-29T10:00:00.800Z",
      error: null,
    });
    store.close();
  }

  it("writes the report where --out says, via a session prefix", async () => {
    const dir = tmpDir();
    seedStore(dir);
    writeFileSync(
      join(dir, "config.toml"),
      `[storage]\ndir = "${join(dir, "data")}"\n\n[providers.anthropic]\nupstream = "https://api.anthropic.com"\n`,
    );
    process.env.AAP_CONFIG = join(dir, "config.toml");

    const store = openStore(join(dir, "data"));
    await runParse(store, {}, { all: true });
    store.close();

    const out = join(dir, "out.html");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.join(" "));
    });

    reportSession(["sess-cl", "--out", out]);

    expect(lines.join("\n")).toContain("report:");
    const html = readFileSync(out, "utf8");
    expect(html).toContain("sess-cli");
    expect(html).toContain("claude-sonnet-4-5");
  });

  it("fails cleanly for an unknown session", () => {
    const dir = tmpDir();
    seedStore(dir);
    writeFileSync(
      join(dir, "config.toml"),
      `[storage]\ndir = "${join(dir, "data")}"\n\n[providers.anthropic]\nupstream = "https://api.anthropic.com"\n`,
    );
    process.env.AAP_CONFIG = join(dir, "config.toml");
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });

    reportSession(["does-not-exist"]);

    expect(errors.join("\n")).toContain("not found");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});
