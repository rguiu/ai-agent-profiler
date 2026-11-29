import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSearchStore } from "../search-store.js";
import {
  discoverGeminiSessions,
  geminiTmpDir,
  importGeminiSession,
  readGeminiSession,
} from "./gemini.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-gemini-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

function chatsDir(home: string, hash = "abc123"): string {
  const dir = join(geminiTmpDir(home), hash, "chats");
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Older Gemini CLI: one JSON document per session.
function writeJsonSession(home: string): string {
  const path = join(chatsDir(home), "session-2026-11-29T10-00-abc.json");
  writeFileSync(
    path,
    JSON.stringify({
      sessionId: "gemini-json",
      startTime: "2026-11-29T10:00:00.000Z",
      messages: [
        {
          id: "m1",
          timestamp: "2026-11-29T10:00:01.000Z",
          type: "user",
          content: "Add a daily revenue chart to the analytics page",
        },
        {
          id: "m2",
          timestamp: "2026-11-29T10:00:05.000Z",
          type: "gemini",
          model: "gemini-3-pro",
          content: [{ text: "I will start with the data layer." }],
        },
        {
          id: "m3",
          type: "info",
          content: "tokens used: 1200",
        },
      ],
    }),
  );
  return path;
}

// Newer Gemini CLI: JSONL, session_metadata first (gemini-cli#15292).
function writeJsonlSession(home: string): string {
  const path = join(
    chatsDir(home, "def456"),
    "session-2026-11-29T11-00-def.jsonl",
  );
  const lines = [
    { type: "session_metadata", sessionId: "gemini-jsonl" },
    {
      id: "n1",
      timestamp: "2026-11-29T11:00:01.000Z",
      type: "user",
      content: "Why is the checkout total wrong?",
    },
    {
      id: "n2",
      timestamp: "2026-11-29T11:00:04.000Z",
      type: "gemini",
      content: "Because the discount is applied after tax.",
    },
  ];
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
  return path;
}

describe("discoverGeminiSessions", () => {
  it("finds .json and .jsonl sessions under chats/", () => {
    const home = tmpDir();
    const json = writeJsonSession(home);
    const jsonl = writeJsonlSession(home);
    const found = discoverGeminiSessions(home).sort();
    expect(found).toEqual([json, jsonl].sort());
  });

  it("returns an empty list without ~/.gemini", () => {
    expect(discoverGeminiSessions(tmpDir())).toEqual([]);
  });
});

describe("readGeminiSession", () => {
  it("reads the JSON document form", () => {
    const home = tmpDir();
    const { sessionId, messages, model } = readGeminiSession(
      writeJsonSession(home),
    );
    expect(sessionId).toBe("gemini-json");
    expect(messages).toHaveLength(3);
    expect(model).toBe("gemini-3-pro");
  });

  it("reads the JSONL form and takes the id from session_metadata", () => {
    const home = tmpDir();
    const { sessionId, messages } = readGeminiSession(writeJsonlSession(home));
    expect(sessionId).toBe("gemini-jsonl");
    expect(messages).toHaveLength(2);
  });
});

describe("importGeminiSession", () => {
  it("indexes user and gemini turns with provider/model metadata", () => {
    const home = tmpDir();
    const path = writeJsonSession(home);
    const search = openSearchStore(tmpDir());

    const summary = importGeminiSession(path, search, new Set());
    expect(summary.messages).toBe(2);

    const hit = search.search({ query: "revenue chart" });
    expect(hit[0]?.session_id).toBe("gemini-json");
    expect(hit[0]?.provider).toBe("google");

    const answer = search.search({ query: "data layer" });
    expect(answer[0]?.model).toBe("gemini-3-pro");

    search.close();
  });

  it("is incremental across runs", () => {
    const home = tmpDir();
    const path = writeJsonlSession(home);
    const search = openSearchStore(tmpDir());
    importGeminiSession(path, search, new Set());

    const second = importGeminiSession(
      path,
      search,
      search.indexedRequestIds(),
    );
    expect(second.messages).toBe(0);
    expect(second.chunks).toBe(0);
    search.close();
  });
});
