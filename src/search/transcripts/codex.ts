import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  buildDrafts,
  filePathFromArgs,
  itemsFromMessage,
  type ChunkItem,
} from "../extract.js";
import type { SearchStore } from "../search-store.js";

export interface CodexImportSummary {
  transcripts: number;
  messages: number;
  chunks: number;
}

export function codexSessionsDir(home: string = homedir()): string {
  return join(home, ".codex", "sessions");
}

// Rollouts live in date directories: sessions/YYYY/MM/DD/rollout-*.jsonl.
export function discoverCodexRollouts(home?: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        out.push(path);
      }
    }
  };
  walk(codexSessionsDir(home), 0);
  return out;
}

interface CodexMeta {
  sessionId: string;
  cwd: string | null;
  timestamp: string | null;
  model: string | null;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toolCallItem(
  name: string,
  args: unknown,
  callId: string | null,
  toolNameById: Map<string, string>,
): ChunkItem {
  if (callId) toolNameById.set(callId, name);
  const argsText = typeof args === "string" ? args : textOf(args);
  return {
    kind: "tool_call",
    role: "assistant",
    toolName: name,
    filePath: filePathFromArgs(argsText),
    isError: false,
    text: argsText ? `${name} ${argsText}` : name,
  };
}

function toolResultItem(
  callId: string | null,
  output: unknown,
  toolNameById: Map<string, string>,
): ChunkItem {
  return {
    kind: "tool_result",
    role: "tool",
    toolName: callId ? (toolNameById.get(callId) ?? null) : null,
    filePath: null,
    isError: false,
    text: textOf(output),
  };
}

/** One `response_item` → the same chunk shapes the extractor emits for chats. */
function itemsFromResponseItem(
  payload: Record<string, unknown>,
  toolNameById: Map<string, string>,
): ChunkItem[] {
  const type = payload.type;
  if (type === "message") {
    const role = payload.role === "assistant" ? "assistant" : "user";
    return itemsFromMessage(role, payload, toolNameById);
  }
  if (type === "function_call" || type === "custom_tool_call") {
    const name = typeof payload.name === "string" ? payload.name : "tool";
    return [
      toolCallItem(
        name,
        payload.arguments ?? payload.input ?? "",
        typeof payload.call_id === "string" ? payload.call_id : null,
        toolNameById,
      ),
    ];
  }
  if (type === "function_call_output" || type === "custom_tool_call_output") {
    return [
      toolResultItem(
        typeof payload.call_id === "string" ? payload.call_id : null,
        payload.output,
        toolNameById,
      ),
    ];
  }
  // reasoning / agent_message / world_state: not conversation content we index.
  return [];
}

/**
 * Import one Codex CLI rollout (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 *
 * One rollout file is append-only, so the line ordinal is a stable request key.
 * A resumed session writes a new rollout that replays earlier items under the
 * same content, and the (session_id, content_hash) index deduplicates those.
 */
export function importCodexRollout(
  path: string,
  search: SearchStore,
  indexed: ReadonlySet<string>,
): CodexImportSummary {
  const content = readFileSync(path, "utf8");
  const toolNameById = new Map<string, string>();
  let meta: CodexMeta = {
    sessionId: basename(path, ".jsonl"),
    cwd: null,
    timestamp: null,
    model: null,
  };
  let messages = 0;
  let chunks = 0;

  content.split("\n").forEach((line, ordinal) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let record: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed !== "object" || parsed === null) return;
      record = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const payload =
      typeof record.payload === "object" && record.payload !== null
        ? (record.payload as Record<string, unknown>)
        : {};

    if (record.type === "session_meta") {
      meta = {
        sessionId:
          (typeof payload.session_id === "string" && payload.session_id) ||
          (typeof payload.id === "string" && payload.id) ||
          meta.sessionId,
        cwd: typeof payload.cwd === "string" ? payload.cwd : meta.cwd,
        timestamp:
          typeof record.timestamp === "string"
            ? record.timestamp
            : meta.timestamp,
        model: meta.model,
      };
      return;
    }

    if (record.type === "turn_context") {
      if (typeof payload.model === "string") meta.model = payload.model;
      if (typeof payload.cwd === "string") meta.cwd = payload.cwd;
      return;
    }

    if (record.type !== "response_item") return;
    const requestId = `codex:${meta.sessionId}:${ordinal}`;
    const items = itemsFromResponseItem(payload, toolNameById);
    if (items.length === 0 || indexed.has(requestId)) return;

    chunks += search.indexRequest(
      requestId,
      {
        requestId,
        sessionId: meta.sessionId,
        ts:
          typeof record.timestamp === "string"
            ? record.timestamp
            : meta.timestamp,
        model: meta.model,
        provider: "openai",
        requestKind: null,
        repo: null,
        cwd: meta.cwd,
        client: "codex-import",
      },
      buildDrafts(items, requestId),
    );
    messages++;
  });

  return { transcripts: 1, messages, chunks };
}
