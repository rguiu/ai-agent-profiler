/**
 * Synthetic traces for `aap demo`.
 *
 * The point is to show the product without asking anyone to reroute a real
 * agent first, so the data is shaped to exercise the features the profiler
 * exists for: prompt-cache writes then reads, a cache break when the tool list
 * changes, a file read three times, one oversized tool result, and an upstream
 * error. Timestamps are relative to `now` so `aap usage --days 30` always sees
 * the demo.
 */

const MINUTE = 60_000;

export interface DemoRequest {
  id: string;
  provider: string;
  path: string;
  startedAt: string;
  endedAt: string;
  latencyMs: number;
  status: number;
  error: string | null;
  requestBytes: number;
  responseBytes: number;
  trace: unknown[];
}

export interface DemoSession {
  id: string;
  client: string;
  cwd: string;
  repo: string;
  startedAt: string;
  meta: Record<string, string>;
  requests: DemoRequest[];
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

/** One captured exchange in the same NDJSON shape the proxy writes. */
function trace(request: unknown, response: unknown, status = 200): unknown[] {
  return [
    { type: "request", ts: 0, headers: { "content-type": "application/json" } },
    { type: "request_body", ts: 0, data: b64(request) },
    {
      type: "response",
      ts: 0,
      status,
      headers: { "content-type": "application/json" },
    },
    { type: "response_body", ts: 0, data: b64(response) },
    { type: "end", ts: 0 },
  ];
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Filler with realistic byte weight, so token estimates are not toys. */
function filler(sentence: string, times: number): string {
  return Array.from({ length: times }, (_, i) => `${i + 1}. ${sentence}`).join(
    "\n",
  );
}

const MODEL_CLAUDE = "claude-sonnet-4-5";
const MODEL_DEEPSEEK = "deepseek-v4.1-flash";

const SYSTEM_PROMPT = [
  "You are Claude Code, an interactive CLI tool that helps users with software engineering tasks.",
  "",
  "<env>",
  "Working directory: /Users/dev/checkout-service",
  "Is directory a git repo: yes",
  "Platform: darwin",
  "</env>",
  "",
  filler(
    "Prefer editing existing files over creating new ones, and never commit unless explicitly asked.",
    6,
  ),
].join("\n");

/** Deliberately verbose definitions: ~8k characters, which is the point. */
const CLAUDE_TOOLS = [
  {
    name: "Read",
    description: filler(
      "Reads a file from the local filesystem. You must specify an absolute path or a path relative to the working directory.",
      8,
    ),
    input_schema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "Bash",
    description: filler(
      "Executes a given bash command in a persistent shell session. Avoid interactive commands.",
      8,
    ),
    input_schema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
  {
    name: "Edit",
    description: filler(
      "Performs exact string replacements in files. The old string must match exactly.",
      8,
    ),
    input_schema: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["file_path", "old_string", "new_string"],
    },
  },
  {
    name: "Grep",
    description: filler(
      "A powerful search tool built on ripgrep. Supports regular expressions and glob filters.",
      8,
    ),
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
      },
      required: ["pattern"],
    },
  },
];

const SESSION_FILE = [
  "export class SessionStore {",
  "  constructor(private readonly file: string) {}",
  "",
  "  read(id: string): Session | undefined {",
  "    return this.rows.get(id);",
  "  }",
  "}",
  "",
  filler(
    "// legacy guard kept for the migration path: do not remove until v3 is fully rolled out.",
    40,
  ),
].join("\n");

const CART_FILE = [
  "export function cartTotal(lines: CartLine[]): number {",
  "  return lines.reduce((sum, l) => sum + l.price * l.quantity, 0);",
  "}",
  "",
  filler("// TODO: handle discounts and tax in the same pass.", 30),
].join("\n");

const TEST_LOG = filler(
  "PASS tests/checkout/cart.test.ts > applies the discount before tax (12 ms)",
  45,
);

function anthropicRequest(
  messages: unknown[],
  tools: unknown[] = CLAUDE_TOOLS,
): unknown {
  return {
    model: MODEL_CLAUDE,
    max_tokens: 8192,
    stream: true,
    system: SYSTEM_PROMPT,
    tools,
    messages,
  };
}

function anthropicToolUse(
  id: string,
  name: string,
  input: Record<string, unknown>,
  usage: Record<string, number>,
  index: number,
): unknown {
  return {
    id: `msg_demo_a${index}`,
    type: "message",
    role: "assistant",
    model: MODEL_CLAUDE,
    content: [{ type: "tool_use", id, name, input }],
    stop_reason: "tool_use",
    usage,
  };
}

function textResponse(
  model: string,
  text: string,
  usage: Record<string, number>,
  index: number,
): unknown {
  return {
    id: `msg_demo_a${index}`,
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage,
  };
}

function toolResult(toolUseId: string, content: string): unknown {
  return {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: toolUseId, content }],
  };
}

function assistantToolUse(
  id: string,
  name: string,
  input: Record<string, unknown>,
): unknown {
  return {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input }],
  };
}

function request(
  now: number,
  index: number,
  sessionId: string,
  provider: string,
  offsetMinutes: number,
  latencyMs: number,
  traceEvents: unknown[],
  extra: Partial<DemoRequest> = {},
): DemoRequest {
  const started = now - offsetMinutes * MINUTE;
  const ended = started + latencyMs;
  const id = `req-${sessionId}-${index}`;
  return {
    id,
    provider,
    path: provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions",
    startedAt: iso(started),
    endedAt: iso(ended),
    latencyMs,
    status: 200,
    error: null,
    requestBytes: 4096,
    responseBytes: 2048,
    trace: traceEvents,
    ...extra,
  };
}

/**
 * Two sessions: a Claude Code cache story and a cheaper opencode/DeepSeek
 * session that ends in an upstream error. Together they give `aap compare`,
 * `aap health` and `aap advise` something to say.
 */
export function demoSessions(now: number = Date.now()): DemoSession[] {
  const claudeId = "demo-checkout";
  const openaiId = "demo-analytics";

  const claude: DemoRequest[] = [];

  // 1. Cold cache: the whole system prompt + tool list is written to the cache.
  claude.push(
    request(
      now,
      1,
      claudeId,
      "anthropic",
      120,
      2100,
      trace(
        anthropicRequest([
          {
            role: "user",
            content: "The checkout total is wrong in CI. Find the cause.",
          },
        ]),
        anthropicToolUse(
          "toolu_read_1",
          "Read",
          { file_path: "src/auth/session.ts" },
          {
            input_tokens: 850,
            cache_creation_input_tokens: 11_400,
            cache_read_input_tokens: 0,
            output_tokens: 96,
          },
          1,
        ),
      ),
    ),
  );

  // 2. Warm cache, first look at the cart.
  claude.push(
    request(
      now,
      2,
      claudeId,
      "anthropic",
      118,
      1900,
      trace(
        anthropicRequest([
          {
            role: "user",
            content: "The checkout total is wrong in CI. Find the cause.",
          },
          assistantToolUse("toolu_read_1", "Read", {
            file_path: "src/auth/session.ts",
          }),
          toolResult("toolu_read_1", SESSION_FILE),
          {
            role: "user",
            content: "Now check how the cart total is computed.",
          },
        ]),
        anthropicToolUse(
          "toolu_read_2",
          "Read",
          { file_path: "src/checkout/cart.ts" },
          {
            input_tokens: 720,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 11_900,
            output_tokens: 104,
          },
          2,
        ),
      ),
    ),
  );

  // 3. A big tool result (the test log) is the amplification the advice warns about.
  claude.push(
    request(
      now,
      3,
      claudeId,
      "anthropic",
      115,
      2600,
      trace(
        anthropicRequest([
          {
            role: "user",
            content: "The checkout total is wrong in CI. Find the cause.",
          },
          assistantToolUse("toolu_read_2", "Read", {
            file_path: "src/checkout/cart.ts",
          }),
          toolResult("toolu_read_2", CART_FILE),
          {
            role: "user",
            content: "Run the checkout tests and show me failures.",
          },
        ]),
        anthropicToolUse(
          "toolu_bash_1",
          "Bash",
          { command: "npm test -- --run tests/checkout" },
          {
            input_tokens: 800,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 12_100,
            output_tokens: 130,
          },
          3,
        ),
      ),
    ),
  );

  // 4-5. The same file read twice more: repeated_file_read.
  claude.push(
    request(
      now,
      4,
      claudeId,
      "anthropic",
      112,
      31_000,
      trace(
        anthropicRequest([
          {
            role: "user",
            content: "The checkout total is wrong in CI. Find the cause.",
          },
          assistantToolUse("toolu_bash_1", "Bash", {
            command: "npm test -- --run tests/checkout",
          }),
          toolResult("toolu_bash_1", TEST_LOG),
          {
            role: "user",
            content: "Why does session lookups return undefined?",
          },
        ]),
        anthropicToolUse(
          "toolu_read_3",
          "Read",
          { file_path: "src/auth/session.ts" },
          {
            input_tokens: 760,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 13_400,
            output_tokens: 118,
          },
          4,
        ),
      ),
      { latencyMs: 31_000 },
    ),
  );

  claude.push(
    request(
      now,
      5,
      claudeId,
      "anthropic",
      108,
      2400,
      trace(
        anthropicRequest([
          {
            role: "user",
            content: "The checkout total is wrong in CI. Find the cause.",
          },
          assistantToolUse("toolu_read_3", "Read", {
            file_path: "src/auth/session.ts",
          }),
          toolResult("toolu_read_3", SESSION_FILE),
          { role: "user", content: "Trace where the session id is dropped." },
        ]),
        anthropicToolUse(
          "toolu_read_4",
          "Read",
          { file_path: "src/auth/session.ts" },
          {
            input_tokens: 780,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 13_900,
            output_tokens: 122,
          },
          5,
        ),
      ),
    ),
  );

  // 6. The tool list changed (Glob appears): the cache no longer matches, so the
  // whole prefix is written again. This is the cache break `aap health` flags.
  claude.push(
    request(
      now,
      6,
      claudeId,
      "anthropic",
      104,
      3200,
      trace(
        anthropicRequest(
          [
            {
              role: "user",
              content: "The checkout total is wrong in CI. Find the cause.",
            },
            assistantToolUse("toolu_read_4", "Read", {
              file_path: "src/auth/session.ts",
            }),
            toolResult("toolu_read_4", SESSION_FILE),
            {
              role: "user",
              content: "Okay, apply the fix and summarise what changed.",
            },
          ],
          [
            ...CLAUDE_TOOLS,
            {
              name: "Glob",
              description: filler(
                "Fast file pattern matching tool that works with any codebase size.",
                8,
              ),
              input_schema: {
                type: "object",
                properties: { pattern: { type: "string" } },
                required: ["pattern"],
              },
            },
          ],
        ),
        textResponse(
          MODEL_CLAUDE,
          "Fixed: the session id was read from the wrong field before the cart lookup; the cache break came from adding the Glob tool mid-session.",
          {
            input_tokens: 1200,
            cache_creation_input_tokens: 12_600,
            cache_read_input_tokens: 0,
            output_tokens: 640,
          },
          6,
        ),
      ),
    ),
  );

  const openai: DemoRequest[] = [
    request(
      now,
      1,
      openaiId,
      "openai",
      90,
      1400,
      trace(
        {
          model: MODEL_DEEPSEEK,
          messages: [
            { role: "system", content: "You are opencode, a terminal agent." },
            {
              role: "user",
              content: "Add a daily revenue chart to the analytics page.",
            },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "read",
                description: filler("Read a file from disk.", 6),
                parameters: {
                  type: "object",
                  properties: { path: { type: "string" } },
                  required: ["path"],
                },
              },
            },
          ],
        },
        {
          id: "chatcmpl-demo-1",
          object: "chat.completion",
          model: MODEL_DEEPSEEK,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Looking at the page." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 2200, completion_tokens: 150 },
        },
      ),
    ),
    request(
      now,
      2,
      openaiId,
      "openai",
      88,
      900,
      trace(
        {
          model: MODEL_DEEPSEEK,
          messages: [
            { role: "system", content: "You are opencode, a terminal agent." },
            { role: "user", content: "Render the chart." },
          ],
        },
        { error: { message: "upstream unavailable", type: "server_error" } },
        500,
      ),
      { status: 500, error: "upstream unavailable" },
    ),
    request(
      now,
      3,
      openaiId,
      "openai",
      86,
      1700,
      trace(
        {
          model: MODEL_DEEPSEEK,
          messages: [
            { role: "system", content: "You are opencode, a terminal agent." },
            { role: "user", content: "Retry after the provider recovered." },
          ],
        },
        {
          id: "chatcmpl-demo-3",
          object: "chat.completion",
          model: MODEL_DEEPSEEK,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Done — chart added." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 2400, completion_tokens: 180 },
        },
      ),
    ),
  ];

  return [
    {
      id: claudeId,
      client: "claude-code",
      cwd: "/Users/dev/checkout-service",
      repo: "demo/checkout-service",
      startedAt: iso(now - 120 * MINUTE),
      meta: { run: "demo", task: "checkout-fix" },
      requests: claude,
    },
    {
      id: openaiId,
      client: "opencode",
      cwd: "/Users/dev/analytics-dashboard",
      repo: "demo/analytics-dashboard",
      startedAt: iso(now - 90 * MINUTE),
      meta: { run: "demo", task: "analytics-chart" },
      requests: openai,
    },
  ];
}
