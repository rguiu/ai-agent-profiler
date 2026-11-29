import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runParse } from "../parse/index.js";
import { openStore } from "../store/index.js";
import { compactTokens, renderStatusline, statusline } from "./statusline.js";

const tempDirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-statusline-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.AAP_CONFIG;
});

describe("compactTokens", () => {
  it("keeps the line short", () => {
    expect(compactTokens(0)).toBe("0");
    expect(compactTokens(999)).toBe("999");
    expect(compactTokens(128_400)).toBe("128k");
    expect(compactTokens(1_240_000)).toBe("1.2M");
  });
});

describe("renderStatusline", () => {
  it("renders cost, tokens and cache share", () => {
    expect(
      renderStatusline({
        requests: 4,
        tokens: 128_400,
        cached: 96_300,
        cost: 0.4212,
      }),
    ).toBe("aap $0.42 · 128k tok · 75% cache");
  });

  it("uses more decimals for sub-cent spend", () => {
    expect(
      renderStatusline({ requests: 1, tokens: 900, cached: 0, cost: 0.0018 }),
    ).toBe("aap $0.0018 · 900 tok · 0% cache");
  });

  it("shows a dash when there are no tokens yet", () => {
    expect(
      renderStatusline({ requests: 0, tokens: 0, cached: 0, cost: 0 }),
    ).toBe("aap $0.0000 · 0 tok · — cache");
  });
});

function seed(dir: string): void {
  const store = openStore(join(dir, "data"));
  store.upsertSession({
    id: "sess-status",
    client: "opencode",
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
          model: "deepseek-v4.1-flash",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      { type: "response", status: 200, headers: {} },
      {
        type: "response_body",
        data: body({
          id: "c1",
          object: "chat.completion",
          model: "deepseek-v4.1-flash",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" } },
          ],
          usage: { prompt_tokens: 1200, completion_tokens: 40 },
        }),
      },
      { type: "end" },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n") + "\n",
  );
  store.insertRequest({
    id: "req-status",
    sessionId: "sess-status",
    provider: "openai",
    method: "POST",
    path: "/v1/chat/completions",
    traceFile,
    startedAt: new Date().toISOString(),
  });
  store.finishRequest("req-status", {
    status: 200,
    latencyMs: 300,
    requestBytes: 100,
    responseBytes: 200,
    endedAt: new Date().toISOString(),
    error: null,
  });
  store.close();
}

describe("aap statusline", () => {
  it("counts today's requests only", async () => {
    const dir = tmpDir();
    seed(dir);
    writeFileSync(
      join(dir, "config.toml"),
      `[storage]\ndir = "${join(dir, "data")}"\n\n[providers.openai]\nupstream = "https://api.openai.com"\n`,
    );
    process.env.AAP_CONFIG = join(dir, "config.toml");

    const store = openStore(join(dir, "data"));
    await runParse(store, {}, { all: true });
    store.close();

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.join(" "));
    });

    statusline(["--json"]);

    const totals = JSON.parse(lines.join("\n")) as {
      requests: number;
      tokens: number;
      cached: number;
      cost: number;
    };
    expect(totals.requests).toBe(1);
    expect(totals.tokens).toBe(1200);
    expect(totals.cost).toBeGreaterThanOrEqual(0);
  });
});
