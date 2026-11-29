import { readFile } from "node:fs/promises";
import type { Config } from "../config/index.js";
import { resolveCost } from "../pricing/index.js";
import { detectRepo } from "../session/index.js";
import { PARSE_MAX_ATTEMPTS, type Store } from "../store/index.js";
import {
  extractResponseText,
  parseTrace,
  summarizeMessages,
  type ParsedToolResult,
  type TraceEvent,
} from "./parse.js";

export interface ParseSummary {
  total: number;
  parsed: number;
  failed: number;
}

export async function runParse(
  store: Store,
  pricing: Config["pricing"],
  opts: { all: boolean; builtinPricing?: boolean },
): Promise<ParseSummary> {
  const targets = store.requestsToParse(opts.all);
  const toolResults: ParsedToolResult[] = [];
  // Sessions whose location is already known (or just recovered), so a tick
  // doesn't re-run git for every request in a session.
  const located = new Set<string>();
  // Sessions whose title is known (generated or derived from the first prompt).
  const titled = new Set<string>();
  let parsed = 0;
  let failed = 0;

  for (const target of targets) {
    try {
      const events = await readTraceEvents(target.trace_file);
      const result = parseTrace(events);
      const { cost, source: costSource } = resolveCost(
        result.model,
        result.inputTokens,
        result.outputTokens,
        pricing,
        {
          cachedInputTokens: result.cachedInputTokens,
          cacheCreationTokens: result.cacheCreationTokens,
          providerCost: result.providerCost,
          builtin: opts.builtinPricing !== false,
        },
      );
      store.upsertMetrics({
        requestId: target.id,
        format: result.format,
        model: result.model,
        inputTokens: result.inputTokens,
        cachedInputTokens: result.cachedInputTokens,
        cacheCreationTokens: result.cacheCreationTokens,
        outputTokens: result.outputTokens,
        stopReason: result.stopReason,
        streaming: result.streaming ? 1 : 0,
        toolCallCount: result.toolCalls.length,
        cost,
        costSource,
        parsedAt: new Date().toISOString(),
        messageCount: result.context.messageCount,
        systemTokens: result.context.systemTokens,
        toolsDefined: result.context.toolsDefined,
        toolsTokens: result.context.toolsTokens,
        kind: result.context.kind,
      });
      store.replaceToolCalls(target.id, result.toolCalls);
      for (const toolResult of result.toolResults) toolResults.push(toolResult);

      if (target.session_id && result.context.kind === "title") {
        const responseText = extractResponseText(events);
        if (responseText) {
          store.updateSessionTitle(target.session_id, responseText);
          titled.add(target.session_id);
        }
      } else if (target.session_id && result.context.kind === "recap") {
        const responseText = extractResponseText(events);
        if (responseText)
          store.updateSessionSummary(target.session_id, responseText);
      }

      // Many agents never emit a title-gen request. Fall back to the first real
      // user prompt so the session list is not a wall of UUIDs.
      if (
        target.session_id &&
        result.context.kind === "main" &&
        !titled.has(target.session_id)
      ) {
        const row = store.getSessionRow(target.session_id);
        if (row?.title) {
          titled.add(target.session_id);
        } else {
          const preview = firstUserPreview(events);
          if (preview && store.updateSessionTitle(target.session_id, preview)) {
            titled.add(target.session_id);
          }
        }
      }

      // A session that reached the proxy without a launcher has no cwd/repo.
      // The system prompt carries the working directory, so recover it here —
      // off the hot path — and the session becomes indistinguishable from one
      // registered by `aap run`.
      if (target.session_id && !located.has(target.session_id)) {
        backfillLocation(store, target.session_id, result.context.cwd);
        if (store.getSessionRow(target.session_id)?.cwd) {
          located.add(target.session_id);
        }
      }

      parsed++;
      store.clearParseFailure(target.id);
    } catch (err) {
      failed++;
      const message = (err as Error).message;
      const attempts = store.markParseFailure(target.id, message);
      const terminal = !opts.all && attempts >= PARSE_MAX_ATTEMPTS;
      console.error(
        `parse: ${target.id} failed (attempt ${attempts})${terminal ? " — giving up" : ""}: ${message}`,
      );
    }
  }

  // Correlate tool results (from request bodies) back to the tool calls that
  // produced them, matched by tool id. Done after all calls are (re)written so
  // it is order-independent within a run.
  for (const toolResult of toolResults) {
    store.recordToolResult(
      toolResult.id,
      toolResult.bytes,
      toolResult.tokens,
      toolResult.error,
    );
  }

  return { total: targets.length, parsed, failed };
}

/**
 * First real user prompt, collapsed to a single line and truncated. Used only
 * when a session has no agent-generated title. `summarizeMessages` already
 * extracts the human-readable text from Anthropic/OpenAI content blocks.
 *
 * User messages often start with a harness-injected `<system-reminder>` (plan
 * mode, todo lists) or `<env>` block; those are not what the user asked for.
 * Very short/boilerplate prompts ("hello", "continue") make useless titles, so
 * fall through to the next meaningful user message.
 */
const BOILERPLATE_PROMPT =
  /^(hi|hello|hey|yo|test|testing|ok|okay|yes|no|continue|go|thanks|thank you|ping)$/i;

function cleanPromptText(preview: string): string {
  return preview
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<env>[\s\S]*?<\/env>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstUserPreview(events: TraceEvent[]): string | null {
  const stack = summarizeMessages(events);
  for (const message of stack.messages) {
    if (message.role !== "user") continue;
    const text = cleanPromptText(message.preview);
    if (text.length < 8 || BOILERPLATE_PROMPT.test(text)) continue;
    return text.length > 100 ? `${text.slice(0, 97)}…` : text;
  }
  return null;
}

/** Record cwd/repo for a session that arrived without one. No-op when the
 * request didn't advertise a working directory (control-plane/title calls, or a
 * provider whose system prompt has no `<env>` block). */
function backfillLocation(
  store: Store,
  sessionId: string,
  cwd: string | null,
): void {
  if (!cwd) return;
  const row = store.getSessionRow(sessionId);
  if (!row || row.cwd) return;
  store.backfillSessionLocation(sessionId, cwd, detectRepo(cwd));
}

export async function readTraceEvents(file: string): Promise<TraceEvent[]> {
  const content = await readFile(file, "utf8");
  const events: TraceEvent[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) events.push(JSON.parse(trimmed) as TraceEvent);
  }
  return events;
}
