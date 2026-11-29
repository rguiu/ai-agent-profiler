import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSearchStore } from "../search-store.js";
import {
  codexSessionsDir,
  discoverCodexRollouts,
  importCodexRollout,
} from "./codex.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-codex-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

/** A rollout as documented for Codex CLI 0.153: meta, turn, 4 response items. */
function writeRollout(home: string): string {
  const dir = join(codexSessionsDir(home), "2026", "11", "29");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "rollout-2026-11-29T10-00-00-abc.jsonl");
  const lines: unknown[] = [
    {
      timestamp: "2026-11-29T10:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "rollout-abc",
        session_id: "sess-codex",
        cwd: "/home/dev/widget",
        cli_version: "0.153.4",
      },
    },
    {
      timestamp: "2026-11-29T10:00:01.000Z",
      type: "turn_context",
      payload: { model: "gpt-5-codex", cwd: "/home/dev/widget" },
    },
    {
      timestamp: "2026-11-29T10:00:02.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Fix the flaky checkout test" }],
      },
    },
    {
      timestamp: "2026-11-29T10:00:03.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell",
        arguments: '{"command":["npm","test"]}',
        call_id: "call_1",
      },
    },
    {
      timestamp: "2026-11-29T10:00:04.000Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_1",
        output: "FAIL tests/checkout.test.ts",
      },
    },
    {
      timestamp: "2026-11-29T10:00:05.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "The test fails because the cart total is stale.",
          },
        ],
      },
    },
    {
      timestamp: "2026-11-29T10:00:06.000Z",
      type: "event_msg",
      payload: { type: "token_count", info: null },
    },
  ];
  writeFileSync(
    path,
    lines.map((line) => JSON.stringify(line)).join("\n") + "\n{not json}\n",
  );
  return path;
}

describe("discoverCodexRollouts", () => {
  it("finds rollouts under date directories and ignores other files", () => {
    const home = tmpDir();
    const path = writeRollout(home);
    writeFileSync(join(codexSessionsDir(home), "notes.txt"), "ignored");
    expect(discoverCodexRollouts(home)).toEqual([path]);
  });

  it("returns an empty list when ~/.codex does not exist", () => {
    expect(discoverCodexRollouts(tmpDir())).toEqual([]);
  });
});

describe("importCodexRollout", () => {
  it("indexes messages, tool calls and paired results", () => {
    const home = tmpDir();
    const path = writeRollout(home);
    const search = openSearchStore(tmpDir());

    const summary = importCodexRollout(path, search, new Set());
    expect(summary.messages).toBe(4);
    expect(summary.chunks).toBeGreaterThan(0);

    const prompt = search.search({ query: "flaky checkout" });
    expect(prompt[0]?.session_id).toBe("sess-codex");
    expect(prompt[0]?.cwd).toBe("/home/dev/widget");
    expect(prompt[0]?.model).toBe("gpt-5-codex");
    expect(prompt[0]?.provider).toBe("openai");

    const call = search.search({ query: "", kinds: ["tool_call"] });
    expect(call[0]?.tool_name).toBe("shell");

    const result = search.search({ query: "FAIL", kinds: ["tool_result"] });
    expect(result[0]?.tool_name).toBe("shell");

    search.close();
  });

  it("is incremental: known response items are skipped", () => {
    const home = tmpDir();
    const path = writeRollout(home);
    const search = openSearchStore(tmpDir());
    importCodexRollout(path, search, new Set());

    const second = importCodexRollout(path, search, search.indexedRequestIds());
    expect(second.messages).toBe(0);
    expect(second.chunks).toBe(0);
    search.close();
  });

  it("survives malformed lines", () => {
    const home = tmpDir();
    const path = writeRollout(home);
    const search = openSearchStore(tmpDir());
    expect(() => importCodexRollout(path, search, new Set())).not.toThrow();
    search.close();
  });
});
