import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openStore, PARSE_MAX_ATTEMPTS } from "../store/index.js";
import { runParse } from "./run.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-parse-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

const ANTHROPIC_SSE = [
  `event: message_start`,
  `data: {"type":"message_start","message":{"model":"claude-3-5-sonnet-20241022","usage":{"input_tokens":10,"output_tokens":1}}}`,
  ``,
  `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"get_weather"}}`,
  ``,
  `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' } })}`,
  ``,
  `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":25}}`,
  ``,
].join("\n");

function writeTrace(
  dir: string,
  name = "trace.ndjson",
  sseBody = ANTHROPIC_SSE,
): string {
  const events = [
    { type: "request", headers: {} },
    {
      type: "response",
      status: 200,
      headers: { "content-type": "text/event-stream" },
    },
    {
      type: "response_body",
      data: Buffer.from(sseBody).toString("base64"),
    },
    { type: "end" },
  ];
  const file = join(dir, name);
  writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

// A finished request whose trace file is (or is not yet) on disk.
function insertRequest(
  store: ReturnType<typeof openStore>,
  id: string,
  traceFile: string,
): void {
  store.insertRequest({
    id,
    sessionId: "sess-1",
    provider: "anthropic",
    method: "POST",
    path: "/x",
    traceFile,
    startedAt: "t0",
  });
  store.finishRequest(id, {
    status: 200,
    latencyMs: 1,
    requestBytes: 1,
    responseBytes: 1,
    endedAt: "t1",
    error: null,
  });
}

interface MetricRecord {
  format: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  stop_reason: string;
  streaming: number;
  tool_call_count: number;
  cost: number;
  cost_source: string;
}

describe("runParse", () => {
  it("derives metrics and tool calls from a captured trace", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const traceFile = writeTrace(dir);

    store.insertRequest({
      id: "req-1",
      sessionId: "sess-1",
      provider: "anthropic",
      method: "POST",
      path: "/sess-1/anthropic/v1/messages",
      traceFile,
      startedAt: "2026-01-01T00:00:00Z",
    });
    store.finishRequest("req-1", {
      status: 200,
      latencyMs: 100,
      requestBytes: 50,
      responseBytes: 200,
      endedAt: "2026-01-01T00:00:01Z",
      error: null,
    });

    const summary = await runParse(
      store,
      { "claude-3-5-sonnet-20241022": { inputPerMTok: 3, outputPerMTok: 15 } },
      { all: false },
    );
    store.close();

    expect(summary).toEqual({ total: 1, parsed: 1, failed: 0 });

    const db = new Database(join(dir, "aap.sqlite"));
    const metric = db
      .prepare("SELECT * FROM metrics WHERE request_id = ?")
      .get("req-1") as MetricRecord;
    const tools = db
      .prepare(
        "SELECT name, arguments FROM tool_calls WHERE request_id = ? ORDER BY ordinal",
      )
      .all("req-1") as { name: string; arguments: string | null }[];
    db.close();

    expect(metric.format).toBe("anthropic");
    expect(metric.model).toBe("claude-3-5-sonnet-20241022");
    expect(metric.input_tokens).toBe(10);
    expect(metric.output_tokens).toBe(25);
    expect(metric.stop_reason).toBe("tool_use");
    expect(metric.streaming).toBe(1);
    expect(metric.tool_call_count).toBe(1);
    expect(metric.cost).toBeCloseTo(10e-6 * 3 + 25e-6 * 15);
    expect(metric.cost_source).toBe("config");
    expect(tools.map((t) => t.name)).toEqual(["get_weather"]);
    expect(tools[0]?.arguments).toBe('{"city":"Paris"}');
  });

  it("prefers a provider-reported cost over local pricing", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { model: "claude-sonnet-4-20250514", usage: { input_tokens: 10, output_tokens: 1 } } })}`,
      ``,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 25, cost: 0.75 } })}`,
      ``,
    ].join("\n");
    const traceFile = writeTrace(dir, "provider-cost.ndjson", body);
    insertRequest(store, "req-cost", traceFile);

    await runParse(
      store,
      { "claude-sonnet-4-20250514": { inputPerMTok: 3, outputPerMTok: 15 } },
      { all: false },
    );
    store.close();

    const db = new Database(join(dir, "aap.sqlite"));
    const metric = db
      .prepare("SELECT cost, cost_source FROM metrics WHERE request_id = ?")
      .get("req-cost") as { cost: number; cost_source: string };
    db.close();
    expect(metric.cost).toBeCloseTo(0.75);
    expect(metric.cost_source).toBe("provider");
  });

  it("uses the bundled catalogue when the model has no pricing entry", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    insertRequest(store, "req-builtin", writeTrace(dir, "builtin.ndjson"));

    await runParse(store, {}, { all: false });
    store.close();

    const db = new Database(join(dir, "aap.sqlite"));
    const metric = db
      .prepare("SELECT cost, cost_source FROM metrics WHERE request_id = ?")
      .get("req-builtin") as { cost: number; cost_source: string };
    db.close();
    // claude-3-5-sonnet: 10 fresh input @ $3/M + 25 output @ $15/M
    expect(metric.cost).toBeCloseTo((10 * 3 + 25 * 15) / 1_000_000);
    expect(metric.cost_source).toBe("builtin");
  });

  it("leaves cost null when the bundled catalogue is disabled", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    insertRequest(store, "req-null", writeTrace(dir, "null.ndjson"));

    await runParse(store, {}, { all: false, builtinPricing: false });
    store.close();

    const db = new Database(join(dir, "aap.sqlite"));
    const metric = db
      .prepare("SELECT cost, cost_source FROM metrics WHERE request_id = ?")
      .get("req-null") as { cost: number | null; cost_source: string | null };
    db.close();
    expect(metric.cost).toBeNull();
    expect(metric.cost_source).toBeNull();
  });

  it("derives a session title from the first user prompt", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const requestBody = Buffer.from(
      JSON.stringify({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: "You are a coding agent." },
          { role: "user", content: "Fix the login bug in auth.py" },
        ],
      }),
    ).toString("base64");
    const responseBody = Buffer.from(
      JSON.stringify({
        id: "x",
        object: "chat.completion",
        model: "deepseek-chat",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      }),
    ).toString("base64");
    const file = join(dir, "title.ndjson");
    writeFileSync(
      file,
      [
        { type: "request", headers: {} },
        { type: "request_body", data: requestBody },
        {
          type: "response",
          status: 200,
          headers: { "content-type": "application/json" },
        },
        { type: "response_body", data: responseBody },
        { type: "end" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    insertRequest(store, "req-title", file);
    store.upsertSession({
      id: "sess-1",
      client: "opencode",
      startedAt: "t0",
    });

    await runParse(store, {}, { all: false });
    const row = store.getSessionRow("sess-1");
    store.close();

    expect(row?.title).toBe("Fix the login bug in auth.py");
  });

  it("sanitizes harness blocks and skips boilerplate prompts when titling", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const requestBody = Buffer.from(
      JSON.stringify({
        model: "deepseek-chat",
        messages: [
          { role: "system", content: "You are a coding agent." },
          { role: "user", content: "hello" },
          {
            role: "user",
            content:
              "<system-reminder> You are in Plan mode. Do not edit files. </system-reminder>\n\nFix the login bug in auth.py",
          },
        ],
      }),
    ).toString("base64");
    const responseBody = Buffer.from(
      JSON.stringify({
        id: "x",
        object: "chat.completion",
        model: "deepseek-chat",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      }),
    ).toString("base64");
    const file = join(dir, "title-sanitize.ndjson");
    writeFileSync(
      file,
      [
        { type: "request", headers: {} },
        { type: "request_body", data: requestBody },
        {
          type: "response",
          status: 200,
          headers: { "content-type": "application/json" },
        },
        { type: "response_body", data: responseBody },
        { type: "end" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    insertRequest(store, "req-title-sanitize", file);
    store.upsertSession({
      id: "sess-1",
      client: "opencode",
      startedAt: "t0",
    });

    await runParse(store, {}, { all: false });
    const row = store.getSessionRow("sess-1");
    store.close();

    expect(row?.title).toBe("Fix the login bug in auth.py");
  });

  it("is idempotent and skips already-parsed requests", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const traceFile = writeTrace(dir);
    store.insertRequest({
      id: "req-1",
      sessionId: "sess-1",
      provider: "anthropic",
      method: "POST",
      path: "/x",
      traceFile,
      startedAt: "t0",
    });
    store.finishRequest("req-1", {
      status: 200,
      latencyMs: 1,
      requestBytes: 1,
      responseBytes: 1,
      endedAt: "t1",
      error: null,
    });

    expect((await runParse(store, {}, { all: false })).parsed).toBe(1);
    expect((await runParse(store, {}, { all: false })).parsed).toBe(0);
    expect((await runParse(store, {}, { all: true })).parsed).toBe(1);
    store.close();
  });

  it("stops retrying a trace that is gone after bounded attempts", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    insertRequest(store, "req-1", join(dir, "gone.ndjson"));

    for (let attempt = 1; attempt <= PARSE_MAX_ATTEMPTS; attempt++) {
      expect(await runParse(store, {}, { all: false })).toEqual({
        total: 1,
        parsed: 0,
        failed: 1,
      });
    }

    // Past the cap the request is no longer selected, so the parse tick stops
    // retrying (and re-logging) it forever.
    expect(await runParse(store, {}, { all: false })).toEqual({
      total: 0,
      parsed: 0,
      failed: 0,
    });

    const db = new Database(join(dir, "aap.sqlite"));
    const row = db
      .prepare("SELECT parse_attempts, parse_error FROM requests WHERE id = ?")
      .get("req-1") as { parse_attempts: number; parse_error: string };
    db.close();
    store.close();
    expect(row.parse_attempts).toBe(PARSE_MAX_ATTEMPTS);
    expect(row.parse_error).toContain("ENOENT");
  });

  it("recovers once the trace appears and clears the failure state", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    insertRequest(store, "req-1", join(dir, "late.ndjson"));

    expect((await runParse(store, {}, { all: false })).failed).toBe(1);
    writeTrace(dir, "late.ndjson");
    expect((await runParse(store, {}, { all: false })).parsed).toBe(1);

    const db = new Database(join(dir, "aap.sqlite"));
    const row = db
      .prepare("SELECT parse_attempts, parse_error FROM requests WHERE id = ?")
      .get("req-1");
    db.close();
    store.close();
    expect(row).toEqual({ parse_attempts: 0, parse_error: null });
  });

  it("retries failed requests on an explicit --all parse", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    insertRequest(store, "req-1", join(dir, "gone.ndjson"));
    for (let attempt = 0; attempt < PARSE_MAX_ATTEMPTS; attempt++) {
      await runParse(store, {}, { all: false });
    }
    expect((await runParse(store, {}, { all: false })).total).toBe(0);
    expect(await runParse(store, {}, { all: true })).toEqual({
      total: 1,
      parsed: 0,
      failed: 1,
    });
    store.close();
  });

  it("correlates a tool result in a later request back to its tool call", async () => {
    const dir = tmpDir();
    const store = openStore(dir);

    const noToolResponse = [
      `data: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":30}}}`,
      ``,
      `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`,
      ``,
    ].join("\n");
    const write = (name: string, events: unknown[]): string => {
      const file = join(dir, name);
      writeFileSync(
        file,
        events.map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      return file;
    };

    // r1 response calls tool_use id "t1"
    const r1 = write("r1.ndjson", [
      { type: "request", headers: {} },
      {
        type: "response",
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
      {
        type: "response_body",
        data: Buffer.from(ANTHROPIC_SSE).toString("base64"),
      },
      { type: "end" },
    ]);
    // r2 request body carries the tool_result for "t1"
    const r2Body = JSON.stringify({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: "RESULT-OUTPUT",
            },
          ],
        },
      ],
    });
    const r2 = write("r2.ndjson", [
      { type: "request", headers: {} },
      { type: "request_body", data: Buffer.from(r2Body).toString("base64") },
      {
        type: "response",
        status: 200,
        headers: { "content-type": "text/event-stream" },
      },
      {
        type: "response_body",
        data: Buffer.from(noToolResponse).toString("base64"),
      },
      { type: "end" },
    ]);

    for (const [id, file, started] of [
      ["req-1", r1, "2026-01-01T00:00:00Z"],
      ["req-2", r2, "2026-01-01T00:01:00Z"],
    ] as const) {
      store.insertRequest({
        id,
        sessionId: "s1",
        provider: "anthropic",
        method: "POST",
        path: "/x",
        traceFile: file,
        startedAt: started,
      });
      store.finishRequest(id, {
        status: 200,
        latencyMs: 1,
        requestBytes: 1,
        responseBytes: 1,
        endedAt: started,
        error: null,
      });
    }

    await runParse(store, {}, { all: false });

    const db = new Database(join(dir, "aap.sqlite"));
    const row = db
      .prepare(
        "SELECT result_bytes, result_tokens FROM tool_calls WHERE tool_id = ?",
      )
      .get("t1") as {
      result_bytes: number | null;
      result_tokens: number | null;
    };
    db.close();
    store.close();

    expect(row.result_bytes).toBe(Buffer.byteLength("RESULT-OUTPUT"));
    expect(row.result_tokens).toBe(Math.ceil("RESULT-OUTPUT".length / 4));
  });
  it("backfills a launcher-less session's cwd from the system prompt", async () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const cwd = tmpDir();
    store.upsertSession({ id: "sess-cwd", startedAt: "t0" });
    // A session that `aap run` registered already knows where it runs.
    store.upsertSession({
      id: "sess-run",
      cwd: "/launcher/cwd",
      startedAt: "t0",
    });

    const body = JSON.stringify({
      model: "claude-3-5-sonnet-20241022",
      system: [
        "You are Claude Code.",
        "<env>",
        `Working directory: ${cwd}`,
        "Is directory a git repo: no",
        "</env>",
      ].join("\n"),
      messages: [{ role: "user", content: "hi" }],
    });
    const traceFile = join(dir, "cwd.ndjson");
    writeFileSync(
      traceFile,
      [
        { type: "request", headers: {} },
        { type: "request_body", data: Buffer.from(body).toString("base64") },
        {
          type: "response",
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
        {
          type: "response_body",
          data: Buffer.from(ANTHROPIC_SSE).toString("base64"),
        },
        { type: "end" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    for (const sessionId of ["sess-cwd", "sess-run"]) {
      const id = `req-${sessionId}`;
      store.insertRequest({
        id,
        sessionId,
        provider: "anthropic",
        method: "POST",
        path: "/x",
        traceFile,
        startedAt: "t0",
      });
      store.finishRequest(id, {
        status: 200,
        latencyMs: 1,
        requestBytes: 1,
        responseBytes: 1,
        endedAt: "t1",
        error: null,
      });
    }

    await runParse(store, {}, { all: false });

    expect(store.getSessionRow("sess-cwd")?.cwd).toBe(cwd);
    expect(store.getSessionRow("sess-run")?.cwd).toBe("/launcher/cwd");
    store.close();
  });
});
