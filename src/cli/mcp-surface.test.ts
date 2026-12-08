import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openStore, type Store } from "../store/index.js";
import { openSearchStore, type SearchStore } from "../search/index.js";
import { registerMcpSurface } from "./mcp.js";
import type { McpSurface } from "../config/index.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-surface-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

function seedRequests(store: Store, count: number, offset = 0): void {
  store.upsertSession({
    id: "s1",
    client: "claude",
    cwd: "/repo",
    repo: null,
    startedAt: "2026-01-01T00:00:00Z",
  });
  for (let i = 0; i < count; i++) {
    const id = `r${offset + i}`;
    store.insertRequest({
      id,
      sessionId: "s1",
      provider: "anthropic",
      method: "POST",
      path: "/s1/anthropic/v1/messages",
      traceFile: `/tmp/${id}.ndjson`,
      startedAt: new Date(
        Date.UTC(2026, 0, 1, 0, 0, 0) + (offset + i) * 60_000,
      ).toISOString(),
    });
    store.finishRequest(id, {
      status: 200,
      latencyMs: 100,
      requestBytes: 10,
      responseBytes: 20,
      endedAt: new Date(
        Date.UTC(2026, 0, 1, 0, 0, 0) + (offset + i) * 60_000 + 100,
      ).toISOString(),
      error: null,
    });
  }
}

interface Harness {
  client: Client;
  store: Store;
  search: SearchStore | null;
  close: () => Promise<void>;
}

async function connect(
  surface: McpSurface,
  opts: { search?: boolean } = {},
): Promise<Harness> {
  const dir = tmpDir();
  const store = openStore(dir);
  seedRequests(store, 3);
  const search = opts.search ? openSearchStore(dir) : null;

  const server = new McpServer({ name: "aap", version: "1" });
  registerMcpSurface(server, { store, search, surface });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientTransport);

  return {
    client,
    store,
    search,
    close: async () => {
      await client.close();
      await server.close();
      store.close();
      search?.close();
    },
  };
}

async function toolNames(client: Client): Promise<string[]> {
  const { tools } = await client.listTools();
  return tools.map((tool) => tool.name).sort();
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const blocks = (result.content ?? []) as Array<{
    type: string;
    text?: string;
  }>;
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

describe("MCP tool surface", () => {
  it("defaults to the two-tool query/describe surface", async () => {
    const h = await connect("query");
    expect(await toolNames(h.client)).toEqual(["describe", "query"]);
    await h.close();
  });

  it("keeps the classic store tools behind the switch", async () => {
    const h = await connect("classic");
    const names = await toolNames(h.client);
    expect(names).toHaveLength(17);
    expect(names).toEqual(
      expect.arrayContaining([
        "get_session",
        "list_sessions",
        "raw_sql",
        "session_health",
        "top_tools",
      ]),
    );
    expect(names).not.toContain("query");
    await h.close();
  });

  it("keeps all 23 classic tools when the search index is enabled", async () => {
    const h = await connect("classic", { search: true });
    expect(await toolNames(h.client)).toHaveLength(23);
    await h.close();
  });
});

describe("query tool", () => {
  it("truncates a full-table SELECT with a marker", async () => {
    const h = await connect("query");
    seedRequests(h.store, 205, 10);

    const result = await h.client.callTool({
      name: "query",
      arguments: { sql: "SELECT id FROM requests" },
    });
    await h.close();

    const text = textOf(result);
    expect(text).toContain("--- TRUNCATED: returned 200 of 208 rows");
  });

  it("rejects writes and multi-statement strings", async () => {
    const h = await connect("query");
    const write = await h.client.callTool({
      name: "query",
      arguments: { sql: "DELETE FROM requests" },
    });
    const multi = await h.client.callTool({
      name: "query",
      arguments: { sql: "SELECT 1; DROP TABLE requests" },
    });
    const surviving = h.store.stats().requests;
    await h.close();

    expect(write.isError).toBe(true);
    expect(textOf(write)).toContain("read-only SELECT");
    expect(multi.isError).toBe(true);
    expect(surviving).toBe(3);
  });

  it("answers describe's worked examples as-is", async () => {
    const h = await connect("query");
    const described = await h.client.callTool({
      name: "describe",
      arguments: {},
    });
    const catalogue = JSON.parse(textOf(described)) as {
      tables: Array<{ name: string }>;
      views: Array<{ name: string }>;
      examples: Array<{ question: string; sql: string }>;
    };

    expect(catalogue.tables.map((t) => t.name)).toEqual([
      "metrics",
      "requests",
      "sessions",
      "tool_calls",
    ]);
    expect(catalogue.views.map((v) => v.name)).toEqual(
      expect.arrayContaining([
        "v_idle_gaps",
        "v_model_usage",
        "v_request_detail",
        "v_session_summary",
        "v_tool_breakdown",
      ]),
    );
    expect(catalogue.examples.length).toBeGreaterThanOrEqual(4);
    expect(catalogue.examples.length).toBeLessThanOrEqual(6);

    for (const example of catalogue.examples) {
      const result = await h.client.callTool({
        name: "query",
        arguments: { sql: example.sql },
      });
      expect(result.isError, `${example.question}: ${example.sql}`).not.toBe(
        true,
      );
    }
    await h.close();
  });
});
