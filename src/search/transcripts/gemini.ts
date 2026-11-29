import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { buildDrafts, itemsFromMessage, type ChunkItem } from "../extract.js";
import type { SearchStore } from "../search-store.js";

export interface GeminiImportSummary {
  sessions: number;
  messages: number;
  chunks: number;
}

export function geminiTmpDir(home: string = homedir()): string {
  return join(home, ".gemini", "tmp");
}

// One directory per project hash, each with a chats/ folder. Gemini stores
// sessions as .json (older) and .jsonl (newer, after google-gemini/gemini-cli#15292).
export function discoverGeminiSessions(home?: string): string[] {
  let projects: string[];
  try {
    projects = readdirSync(geminiTmpDir(home));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const project of projects) {
    const chats = join(geminiTmpDir(home), project, "chats");
    let entries: string[];
    try {
      entries = readdirSync(chats);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("session-")) continue;
      if (!entry.endsWith(".json") && !entry.endsWith(".jsonl")) continue;
      out.push(join(chats, entry));
    }
  }
  return out;
}

interface GeminiMessage {
  id?: string;
  timestamp?: string;
  type?: string;
  content?: unknown;
  model?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text parts of a message, whatever shape the CLI wrote. */
function messageItems(message: GeminiMessage): ChunkItem[] {
  const role =
    message.type === "user"
      ? "user"
      : message.type === "gemini" || message.type === "assistant"
        ? "assistant"
        : null;
  if (role === null) return [];

  const content = message.content;
  if (typeof content === "string") {
    return [
      {
        kind: role === "assistant" ? "response" : "prompt",
        role,
        toolName: null,
        filePath: null,
        isError: false,
        text: content,
      },
    ];
  }
  if (Array.isArray(content)) {
    // Part shapes differ between versions ({text} vs {type:"text",text}).
    const parts = content
      .filter(isRecord)
      .map((part) => ({
        type: "text",
        text: typeof part.text === "string" ? part.text : "",
      }))
      .filter((part) => part.text.length > 0);
    if (parts.length === 0) return [];
    return itemsFromMessage(role, { content: parts }, new Map());
  }
  return [];
}

/**
 * Read a Gemini CLI session file: either one JSON object (older format) or
 * JSONL with a `session_metadata` line followed by messages.
 */
export function readGeminiSession(path: string): {
  sessionId: string;
  messages: GeminiMessage[];
  model: string | null;
} {
  const raw = readFileSync(path, "utf8");
  let sessionId = basename(path).replace(/\.jsonl?$/, "");
  let model: string | null = null;

  try {
    const document = JSON.parse(raw) as unknown;
    if (isRecord(document)) {
      const messages = Array.isArray(document.messages)
        ? (document.messages.filter(isRecord) as GeminiMessage[])
        : [];
      if (typeof document.sessionId === "string")
        sessionId = document.sessionId;
      if (typeof document.session_id === "string")
        sessionId = document.session_id;
      for (const message of messages) {
        if (typeof message.model === "string") {
          model = message.model;
          break;
        }
      }
      return { sessionId, messages, model };
    }
  } catch {
    // Not a single JSON document — fall through to JSONL.
  }

  const messages: GeminiMessage[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) continue;
      record = parsed;
    } catch {
      continue;
    }
    if (record.type === "session_metadata") {
      if (typeof record.sessionId === "string") sessionId = record.sessionId;
      if (typeof record.session_id === "string") sessionId = record.session_id;
      continue;
    }
    if (typeof record.model === "string" && model === null)
      model = record.model;
    messages.push(record as GeminiMessage);
  }
  return { sessionId, messages, model };
}

export function importGeminiSession(
  path: string,
  search: SearchStore,
  indexed: ReadonlySet<string>,
): GeminiImportSummary {
  const { sessionId, messages, model } = readGeminiSession(path);
  let imported = 0;
  let chunks = 0;

  messages.forEach((message, ordinal) => {
    const requestId = `gemini:${sessionId}:${message.id ?? ordinal}`;
    if (indexed.has(requestId)) return;
    const items = messageItems(message);
    if (items.length === 0) return;

    chunks += search.indexRequest(
      requestId,
      {
        requestId,
        sessionId,
        ts: typeof message.timestamp === "string" ? message.timestamp : null,
        model: typeof message.model === "string" ? message.model : model,
        provider: "google",
        requestKind: null,
        repo: null,
        cwd: null,
        client: "gemini-import",
      },
      buildDrafts(items, requestId),
    );
    imported++;
  });

  return { sessions: 1, messages: imported, chunks };
}
