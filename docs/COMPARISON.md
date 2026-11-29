# How `aap` compares to other agent-observability tools

> Last reviewed: 2026-11. Categories move fast; treat vendor feature lists as
> claims, not facts, and re-read this before a release.
>
> Companion docs: [`PRODUCT-STRATEGY.md`](PRODUCT-STRATEGY.md) §7 (positioning),
> [`wrapper/HOOKS-EVALUATION.md`](wrapper/HOOKS-EVALUATION.md) (vs rtk),
> [`USAGE-TELEMETRY.md`](USAGE-TELEMETRY.md) (why fleet telemetry is a separate
> product), [`OBSERVABILITY.md`](OBSERVABILITY.md) (dashboard/API ideas).

## The category boundary

Most tools in this space answer one of two questions:

1. **"What did it cost / who spent it?"** — usage aggregators (ccusage, Claude
   Code `/cost`) and gateways (Helicone, Portkey).
2. **"What did the agent do, and did it work?"** — tracing/eval platforms
   (Langfuse, LangSmith, Phoenix, Braintrust).

`aap` answers a third one: **"why did this session behave and cost the way it
did?"** — from the raw wire traffic of one agent on one machine, with no SDK and
no account. That is a narrower question, and the width is the product.

The practical consequence: we compete with category 1 on install friction and
with category 2 on depth, but we should not try to become either.

## Feature matrix

`●` first-class · `◐` partial/indirect · `○` out of scope by design

|                                                  | aap                 | ccusage           | Langfuse / Phoenix  | LangSmith / Braintrust | Helicone / Portkey | rtk    |
| ------------------------------------------------ | ------------------- | ----------------- | ------------------- | ---------------------- | ------------------ | ------ |
| Runs without an SDK / code change                | ● proxy             | ● reads logs      | ○ SDK/OTel          | ○ SDK                  | ● proxy            | ● hook |
| Local-only by default                            | ●                   | ●                 | ◐ self-host         | ○ cloud-first          | ○ cloud            | ●      |
| Raw request/response bytes kept                  | ●                   | ○                 | ◐ payloads per span | ◐                      | ◐                  | ○      |
| Multi-provider (Anthropic/OpenAI/Bedrock/Ollama) | ●                   | ◐ per agent       | ● via SDK           | ● via SDK              | ●                  | ○      |
| Cost per session                                 | ●                   | ●                 | ●                   | ●                      | ●                  | ○      |
| Cache-hit / prefix analysis                      | ●                   | ◐ tokens only     | ○                   | ○                      | ◐                  | ○      |
| Tool-call and context-growth analysis            | ●                   | ○                 | ◐ traces only       | ◐                      | ○                  | ○      |
| Session behaviour health / advice                | ●                   | ○                 | ○                   | ◐ evals                | ○                  | ○      |
| Cross-session search (full text)                 | ●                   | ○                 | ◐                   | ◐                      | ◐                  | ○      |
| Agent self-introspection (MCP)                   | ●                   | ○                 | ○                   | ○                      | ○                  | ○      |
| Live view while a run is happening               | ○                   | ● `blocks --live` | ◐                   | ◐                      | ●                  | ○      |
| Shareable artifact (one file)                    | ○                   | ◐ terminal/JSON   | ◐ hosted link       | ◐ hosted link          | ◐ hosted link      | ○      |
| Evals / datasets / experiments                   | ○                   | ○                 | ●                   | ●                      | ○                  | ○      |
| Prompt/version management                        | ○                   | ○                 | ●                   | ●                      | ◐                  | ○      |
| Gateway features (routing, caching, rate limits) | ○                   | ○                 | ○                   | ○                      | ●                  | ○      |
| OTel / OpenInference export                      | ○                   | ○                 | ●                   | ● (OTel)               | ◐                  | ○      |
| Zero-install (`npx`)                             | ○ **not published** | ●                 | ○                   | ○                      | ○                  | ◐      |

## Tool by tool

### ccusage (and Claude Code `/cost`)

The closest tool by _audience_, and the benchmark for install friction: `npx
ccusage@latest`, no account, reads the JSONL logs the agents already write.
Reports daily/weekly/monthly/session, 5-hour billing blocks (`--live`), a
statusline mode, JSON output, project breakdown, and 18+ agent sources.

**Where it stops:** token accounting only. It cannot tell you that 40% of your
input tokens were re-sent tool definitions, that the cache broke at request 7,
or that the agent re-read the same file nine times. It also never sees the
request bytes.

**What to copy:** the zero-install path and the "one command, immediate number"
feel. Their 5-hour block view is a genuinely good default framing for
subscription users.

### Langfuse, LangSmith, Arize Phoenix, Braintrust

Full tracing + eval platforms. Langfuse and Phoenix are the self-hostable pair
(Langfuse on its own storage, Phoenix on OpenTelemetry/OpenInference);
Braintrust optimises experiment velocity and CI gates; LangSmith is deepest
inside the LangChain ecosystem. All four assume you instrument the app: an SDK
call, a decorator, or OTel spans. None of them intercept a coding CLI you did
not write.

**Where they stop for our user:** the "instrument your agent" step is exactly
what a profiler should remove. And they model _your application_, not _someone
else's agent binary_: they see the LLM call, not the bash command that produced
the file the model then re-read.

**What to copy:** datasets/experiments (turn a real session into a reproducible
fixture), evals as a first-class object, and the trace waterfall UI. Also their
convention of carrying user feedback/annotations on a trace — cheap, and we
have no equivalent.

### Helicone, Portkey

Proxies, like us — but in front of _your application_ and in service of
gateway concerns: cost/latency logging, caching, rate limits, routing across
providers, guardrails. Helicone's model is "change the base URL and get
observability"; Portkey's is "route and govern traffic".

**Where they stop:** they optimise the request. They do not explain the
agent's behaviour, and they are cloud services holding your prompts.

**What to copy:** (a) budget/guardrail thresholds as an actionable primitive,
(b) the "base URL + one env var" onboarding we already do with `aap route`,
(c) their cost-attribution dimensions (model, project, environment) — we have
most of these in `compare --by`.

### rtk (shell hooks)

Hook-based tool-output filtering for Claude Code: it rewrites `git status` →
`rtk git status` and shrinks output before it enters context. Detailed
comparison in [`wrapper/HOOKS-EVALUATION.md`](wrapper/HOOKS-EVALUATION.md).

**Where it is ahead:** semantic filters (group, dedup with counts, keep
failures). Ours are mostly positional `head`/`tail`, which is the lossy version.
**Where we are ahead:** PATH shadowing is agent-agnostic; a Claude-specific
PreToolUse hook only helps one harness.

### OTel GenAI semantic conventions

Not a product, a schema. It is where every platform above converges, and it is
still experimental — attribute names have already been renamed once
(`gen_ai.system` → `gen_ai.provider.name`). [`USAGE-TELEMETRY.md`](USAGE-TELEMETRY.md)
already recommends the right posture: define an internal schema, map to OTel at
the edge, and don't let our storage contract be someone else's unstable enum.

## Honest gaps

These are real, and they cost us installs:

1. **Not installable by a stranger.** `npm view ai-agent-profiler` is 404; the
   only documented path is clone + native build. ccusage wins this by default.
2. **Nothing to show without a real run.** No demo data, so the first value
   requires rerouting an agent.
3. **Nothing to paste.** Export is Markdown/JSON; every comparable tool gives a
   link, a screenshot or a single file. We give a terminal table.
4. **No live view.** The interesting moment ("this run is burning tokens right
   now") is invisible without a second terminal and `aap usage`.
5. **One-source ingestion.** `aap import` handles Claude Code and opencode;
   ccusage handles 18 agents. Coverage beats precision for onboarding.
6. **Hooks are weak.** Positional truncation, agent-agnostic by design but
   dumber than rtk's filters.
7. **No eval/regression object.** `aap check` can gate a benchmark, but there is
   no way to turn "this session was good" into a fixture and re-run it.

## Feature ideas worth stealing

Ordered by a mix of adoption impact and fit with the local-only, no-SDK
constraint. Effort: **S** ≤ 1 day, **M** 1–3 days, **L** > 3 days.

| #   | Idea                                                                   | Borrowed from                  | Why it fits `aap`                                                                   | Effort |
| --- | ---------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------- | ------ |
| 1   | **Publish to npm + `npx aap demo`**                                    | ccusage                        | Removes the only hard blocker; a bundled fixture session prints a receipt offline   | S/M    |
| 2   | **`aap report <id>` — single-file HTML**                               | Langfuse/LangSmith share links | Reuses `renderMarkdown` + `web/` assets; the artifact people paste into a PR        | M      |
| 3   | **`aap statusline` / compact one-liner**                               | ccusage statusline             | Cheap habit loop; reads the same store, prints today's spend                        | S      |
| 4   | **`aap top` — live run view**                                          | ccusage `blocks --live`        | Poll the store while a session runs: requests, burn rate, cost projection           | M      |
| 5   | **Billing-window view (`aap blocks`)**                                 | ccusage                        | We already have request timestamps + cost; answers "am I near the cap"              | S      |
| 6   | **More transcript sources** (Codex, Gemini CLI, Copilot CLI)           | ccusage                        | Each is a `search/transcripts/*.ts` reader; broadens the funnel without the proxy   | M      |
| 7   | **`aap fixture <session>`** — capture a session as a benchmark fixture | Braintrust/LangSmith datasets  | Closes the loop with the existing harness and `aap check`                           | M      |
| 8   | **`aap budget --max-usd` / `--max-tokens`**                            | Helicone/Portkey guardrails    | `aap check` already exits 1; makes the GitHub Action wedge real                     | S      |
| 9   | **Semantic hook filters** (dedup with counts, group, keep diagnostics) | rtk                            | Fixes the known weak spot in `hook/filter-runner.ts`                                | M      |
| 10  | **OTLP export (opt-in, local-first)**                                  | Langfuse/Phoenix/Honeycomb     | `aap export --otlp http://localhost:4318`; schema-first per `USAGE-TELEMETRY.md`    | M/L    |
| 11  | **Tool-definition / system-prompt diff between sessions**              | Langfuse prompt versions       | We already detect an unstable tool prefix; showing the diff explains the cache miss | M      |
| 12  | **Annotations on a session** (`aap tag` exists; add verdicts/notes)    | Langfuse/LangSmith feedback    | Cheap, makes `compare` and `check` meaningful                                       | S      |
| 13  | **Request waterfall in the dashboard**                                 | all tracing tools              | We have per-request latency and kinds; a timeline makes a stalled stream obvious    | M      |

### Design notes for the top three

**`npx aap demo`.** Ship one small NDJSON fixture (a Claude Code session with
a cache break, a repeated read and a tool-definition bloat) under
`benchmarks/fixtures/`. On first run, seed a throwaway store in a temp dir,
parse it, and print the same output as `aap usage` + `aap health` +
`aap advise`. Keep it offline and deterministic so it doubles as a test.

**`aap report <id>`.** Reuse `renderMarkdown` for content; inline
`web/styles.css` and the few chart helpers inline (no external requests, per
the local-only promise). `--redact` should run the existing `capture/redact`
rules over the HTML too. One file in, one file out.

**`aap top`.** No new daemon: open the store read-only and poll every ~2s for
the newest session's request count, tokens, cost and current tool. It should
degrade to "nothing captured yet, run `aap route --write`" when the proxy is
not in the path — that message is itself onboarding.

## What we should not build

- **An eval authoring platform.** Datasets/experiments are useful; a judge UI,
  prompt manager and scoring pipeline is a different product with a different
  buyer. Steal the _fixture_ idea, not the platform.
- **Gateway features.** Caching, rate limiting, provider routing and retries
  change the request. That breaks the byte-faithful premise and the prompt
  cache, which is the thing we measure.
- **A hosted tier.** See `USAGE-TELEMETRY.md`: fleet usage reporting inverts two
  locked decisions (local-only, raw traces first). If it ever happens, it is a
  separate deployable sharing a schema, not a flag on `aap`.
- **SDK instrumentation.** The whole pitch is "no code changes". If we ship an
  SDK we become Langfuse's weakest competitor.

## Sources

- ccusage docs and feature list: <https://ryoppippi-ccusage.mintlify.app/introduction>
- Langfuse (observability, evals, prompt management): <https://langfuse.com/docs/observability/overview>
- Arize Phoenix / LangSmith / Braintrust comparison: <https://arize.com/compare/arize-alternatives/>
- Helicone vs Portkey (gateway features): <https://helicone.ai/blog/portkey-vs-helicone>
- Portkey cost management: <https://docs.portkey.ai/docs/product/observability/cost-management>
- OpenTelemetry GenAI conventions: discussed in [`USAGE-TELEMETRY.md`](USAGE-TELEMETRY.md)
- rtk: <https://github.com/rtk-ai/rtk>, and our evaluation in
  [`wrapper/HOOKS-EVALUATION.md`](wrapper/HOOKS-EVALUATION.md)
