# Updates, session findings, and opportunities

> Status: 2026-11-29, branch `feat/cost-autopricing`.
> This document records **what changed**, **what the local captured sessions show**, and
> **what to build next** for comparing models and harnesses. It is evidence-first:
> every number below comes from the profiler's own database (`~/.aap/data`), and every
> competitor claim is mapped to a concrete, in-scope idea.

---

## 1. What changed in this branch

| Area        | Change                                                                                                                                                                     | Where                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Cost        | Provider-reported cost is used when present (`usage.cost`, `total_cost`, `cost_usd`, …), then explicit `[pricing]`, then a bundled catalogue                               | `src/parse/parse.ts`, `src/pricing/index.ts`                                          |
| Cost        | `metrics.cost_source` records `provider` / `config` / `builtin`                                                                                                            | `src/store/store.ts`                                                                  |
| Cost        | `aap pricing list \| check \| suggest`                                                                                                                                     | `src/cli/pricing.ts`                                                                  |
| Cost        | Ollama `prompt_eval_cached_count` is read, so cached tokens are not double-billed                                                                                          | `src/parse/parse.ts`                                                                  |
| Cost        | Dashboard shows “provider-reported” vs “estimated (config/builtin)”                                                                                                        | `web/app.js`                                                                          |
| Comparison  | `aap compare --by model\|client\|provider\|project\|harness\|kind\|meta.<tag>` with `--since`, `--project`, `--json`                                                       | `src/cli/compare.ts`, `src/store/store.ts`                                            |
| Comparison  | `GET /compare?by=…` and MCP `compare_groups`                                                                                                                               | `src/api/api.ts`, `src/cli/mcp.ts`                                                    |
| Health      | Deterministic session health: cache regeneration, low cache hit, request errors, unpriced/model-less requests, unknown formats, missing usage, tool errors, context growth | `src/health/index.ts`, `aap health`, `GET /sessions/:id/health`, MCP `session_health` |
| Advice      | Cross-session prioritisation of the same issues: `aap advise`, `GET /advice`, MCP `get_advice`, dashboard “Top fixes”                                                      | `src/advice/index.ts`                                                                 |
| Sessions UI | First-prompt title fallback (72/80 local sessions now titled), compact MM-DD HH:mm timestamp, clamped titles/summaries                                                     | `src/parse/run.ts`, `web/app.js`, `web/styles.css`                                    |
| Usage       | `aap usage [--days N]` — ccusage-style daily/model spend summary                                                                                                           | `src/cli/usage.ts`                                                                    |
| Setup       | `aap doctor` — config, storage, permissions, port, index, pricing, capture and agent checks                                                                                | `src/cli/doctor.ts`                                                                   |
| Parse       | zstd response bodies are decompressed (Node 22.15+; graceful fallback on older Node)                                                                                       | `src/parse/parse.ts`                                                                  |
| Removed     | `aap intro`, introspections directory/tab, `write_report`, `CLAUDE.md` seeding (use `aap mcp` instead)                                                                     | `src/cli/intro.ts` (deleted), `src/api/api.ts`, `web/`                                |
| Removed     | Session-vs-session UI (`Compare with…`, `#/compare/sessions`, `GET /compare/sessions`); aggregate `--by` stays in CLI/API/MCP                                              | `web/app.js`, `src/api/api.ts`                                                        |
| Security    | Host-header allowlist (DNS rebinding); redaction hardened for key-name case/separators                                                                                     | `src/proxy/host.ts`, `src/capture/redact.ts`                                          |
| Packaging   | `aap --version`, correct repository/homepage/bugs, publish config, tarball 359 → 158 files (1.6 MB → 622 KB unpacked)                                                      | `src/cli/aap.ts`, `package.json`                                                      |
| UI          | Modern pass: centered layout, nav pills + active state, card/table polish; session health panel replaces duplicate Recommendations section                                 | `web/styles.css`, `web/app.js`                                                        |
| Docs        | `IMPROVEMENT-PLAN.md`, this document, README/ARCHITECTURE updates                                                                                                          | `docs/`                                                                               |

### Backward compatibility

- Explicit `[pricing."<model>"]` entries still win over everything except a provider-reported cost.
- Config files without `[cost]` load unchanged; `[cost] builtin = true` is the default.
- New SQLite columns are added in place (`ensureColumn`); no table rewrite.
- Existing CLI commands, API endpoints, MCP tool names, trace events and env vars are unchanged, except the intentional removals below.
- Removed intentionally: `aap intro` and `/introspections` (use `aap mcp`), and the session-vs-session dashboard UI (`#/compare/sessions`). Aggregate `aap compare --by …` / `GET /compare` / MCP `compare_groups` remain.
- New commands are additive: `aap health`, `aap usage`, `aap doctor`.
- `aap compare <ids…>` and `--task`/`--run` behave exactly as before; `--by` is additive.
- The Host-header guard is transparent for `localhost`, `127.0.0.1`, `*.localhost` and the
  configured bind host; wildcard binds keep today's remote behaviour.
- zstd support falls back to the previous behaviour on Node versions without `zstdDecompressSync`.

### Validation

- `npm run typecheck` / `npm run lint` clean.
- 544 tests across 47 files pass.
- `aap parse --all` on the local corpus: 6,828 parsed, 0 failures; zstd fix recovered
  2,268 `deepseek-flash` requests.

---

## 2. How the session analysis was done

The local store had been capturing traffic for months:

- 8.8 GB of raw NDJSON traces under `~/.aap/data/traces`
- 80 sessions, 6,829 captured requests
- 77 `opencode` sessions, 2 malformed client labels (`ope`, `code`), 1 empty `claude` session
- 6,828 requests parsed after the zstd fix; 6,775 priced, 53 unpriced (errors/aborted)
- Total estimated cost: **$55.33**

This is a single-user corpus, not a controlled benchmark. Treat the numbers as
hypotheses and directions, not proof of model superiority.

### 2.1 Corpus shape

| Dimension       | Observed                                                                        |
| --------------- | ------------------------------------------------------------------------------- |
| Harnesses       | effectively one: `opencode` (77 sessions)                                       |
| Models          | `deepseek-v4-pro` (4,507 reqs, $49.40) and `deepseek-flash` (2,268 reqs, $5.93) |
| Total cost      | $55.33                                                                          |
| Priced coverage | 6,775 / 6,828 requests                                                          |
| Cache hit rate  | 98% overall                                                                     |
| Avg latency     | ~35 s/request (long tail: p99 is huge; one request 77,767 s)                    |
| Top projects    | Project A $18.02, Project B $11.05, Project C $5.37                             |

The first important finding was a **capture bug**, not a model difference: most recent
DeepSeek responses used `content-encoding: zstd`. The parser handled gzip/br/deflate but
not zstd, so 2,339 requests had no model, tokens or cost. After adding zstd:

- 2,268 `deepseek-flash` requests became parseable ($5.93)
- the `(unknown)` bucket dropped from 2,339 to 53 requests
- projects that looked “free” now show cost

This is a reminder for the product: **data-quality advice must be part of every analysis**.
A zero-cost session should explain itself (“zstd unsupported”, “no pricing”, “aborted”).

### 2.2 Model comparison (naive, all projects)

`aap compare --by model`:

| Model             |  Reqs |   Cost |   $/req | Tok/req | Cache | Tools/req | Result tok | Errors | Latency |
| ----------------- | ----: | -----: | ------: | ------: | ----: | --------: | ---------: | -----: | ------: |
| `deepseek-v4-pro` | 4,507 | $49.40 | $0.0110 | 119,703 |   98% |      1.13 |      2.91M |      0 |  47.3 s |
| `deepseek-flash`  | 2,268 |  $5.93 | $0.0026 | 199,305 |  100% |      1.42 |      1.14M |      3 |   7.6 s |

**Reading:** flash is **4.2× cheaper per request** and **6× faster**, but carries
**~66% more tokens per request** and more tool calls. That does not prove flash is better:
the two models are used on different projects and different time periods (pro mostly
Aug–Oct, flash mostly Nov). This is exactly the confound a comparison tool must make visible.

### 2.3 Model comparison within the same project

`aap compare --by model --project <path>` gives a fairer cut:

| Project   | Model             | Reqs |  Cost |   $/req | Avg context | Latency |
| --------- | ----------------- | ---: | ----: | ------: | ----------: | ------: |
| Project A | `deepseek-v4-pro` |  221 | $2.11 | $0.0095 |       65.5k |  31.6 s |
| Project A | `deepseek-flash`  |  355 | $0.72 | $0.0020 |      171.5k |   4.2 s |
| Project B | `deepseek-v4-pro` |  140 | $1.29 | $0.0092 |       94.8k |   9.7 s |
| Project B | `deepseek-flash`  |  306 | $0.75 | $0.0025 |      167.7k |  12.6 s |
| Project C | `deepseek-v4-pro` |  451 | $3.82 | $0.0085 |       38.8k | 160.7 s |
| Project C | `deepseek-flash`  |  296 | $0.69 | $0.0023 |      107.9k |   6.4 s |

**Hypothesis:** flash is much cheaper/faster per request but inflates context (more
retries/tool calls or less efficient planning). The right question is not “which model is
cheaper?” but “which model completes the task with fewer total tokens and tool calls?”
That requires **task labels and repeated runs**, which the tool now supports via
`--meta task=…`, `--meta harness=…`, and `--by meta.task`.

### 2.4 Tool-output amplification is the biggest lever

Aggregate tool results (post-zstd):

| Tool       | Calls | Result tokens | Errors | Error rate |
| ---------- | ----: | ------------: | -----: | ---------: |
| `read`     | 1,961 |     2,264,487 |      6 |       0.3% |
| `webfetch` |   202 |       547,068 |      1 |       0.5% |
| `shell`    | 1,332 |       490,636 |     40 |       3.0% |
| `bash`     | 1,160 |       292,243 |     70 |       6.0% |
| `grep`     |   309 |       154,411 |      1 |       0.3% |
| `task`     |    41 |       127,873 |      0 |         0% |
| `edit`     | 2,191 |        21,657 |      0 |         0% |
| `write`    |   786 |         8,134 |      0 |         0% |

- `read` alone injects **2.26M result tokens** — more than any other tool.
- `webfetch` is small in call count but large in tokens (2.7k per call).
- `bash`/`shell` fail 3–6% of the time; each failure is a retry and extra context.
- `task` (subagent) is only 41 calls but 128k result tokens and 1M tokens in the
  `search` request-kind group.

Repeated reads are visible in the data:

| Session | File               | Reads | Result tokens |
| ------- | ------------------ | ----: | ------------: |
| S1      | `path/to/menu.py`  |    34 |        41,857 |
| S2      | `path/to/store.ts` |    11 |        29,129 |
| S1      | `path/to/main.py`  |    19 |        21,643 |
| S3      | `path/to/utils.py` |    19 |        16,708 |

These are the “observation cache” and “structured read” wins: an agent that re-reads a
file 34 times is paying for the same bytes 34 times. A content-addressed “unchanged since
turn N” response, or a diff-aware read, would cut this directly.

### 2.5 Cache regeneration is expensive and invisible

The top session (S1, a game project, 458 requests, $6.83) shows:

- 99% cache hit overall
- 4 cache regenerations: two “high” events at **~369,807** and **~402,262 excess tokens**
  (roughly 772k tokens recomputed beyond new content)
- context grew from **695 → 408,985 tokens** (588×)
- `bash` (142 calls) contributed 44k result tokens, `read` (67) 37k, `webfetch` (12) 16k

Across the corpus, 14 sessions had at least one request with zero cache hits; 12 requests
with >1k fresh input and zero cache re-billed **223,293 tokens**. The causes are exactly the
ones the optimizer research predicted: a mid-history mutation, a re-ordered/re-summarised
block, a volatile field in the cached prefix, or a compaction that rewrites history.
This deserves a first-class **cache health** signal (not just a per-session hint).

### 2.6 Request-kind cost

`aap compare --by kind`:

| Kind          |  Reqs |   Cost | Share |   $/req | Tok/req | Cache | Result tok |
| ------------- | ----: | -----: | ----: | ------: | ------: | ----: | ---------: |
| `tool_result` | 5,565 | $39.83 |   72% | $0.0072 | 153,958 |   99% |      2.31M |
| `main`        |   879 | $12.55 |   23% | $0.0143 | 116,129 |   95% |      0.71M |
| `search`      |   236 |  $2.54 |  4.6% | $0.0108 |  41,971 |   87% |      1.02M |
| `title`       |    68 |  $0.22 |  0.4% | $0.0032 |   1,568 |   43% |          0 |
| `unknown`     |    79 |  $0.19 |  0.3% | $0.0024 | 218,761 |  100% |         4k |

The agent’s post-tool turns are the cost centre, not the human’s question. The `search`
group has the worst cache hit rate (87%) and injects 1M result tokens — a candidate for a
cheaper model or a tighter search/read tool.

### 2.7 Data quality

- 53 requests still have no model: aborted sockets (`aborted`, `ECONNRESET`, `EPIPE`),
  HTTP 402/500, or empty bodies. They should be shown as “unpriced/aborted”, not “$0”.
- Client labels contain `ope`/`code` (truncated user-agent parsing) and one empty `claude`
  session. Normalising/bucketing those avoids confusing `--by client`.
- A `$0` project is almost always a data problem (zstd, no pricing, no model), not free usage.
  `aap pricing check` and a future `aap advise` should say so.

---

## 3. What this implies for model and harness improvement

### 3.1 Harness levers, in order of expected payoff

1. **Bound tool output at the source** (`read`, `webfetch`, `shell`, `bash`). The hooks
   already exist; measure them. A 20–30% cut in result tokens is larger than most model
   price differences.
2. **Eliminate repeated reads** with an observation cache or diff-aware read. The data
   shows single files read 19–34 times.
3. **Reduce shell failures/retries** (6% bash error rate) by returning exit codes,
   actionable stderr, and bounded output; retries are pure waste.
4. **Protect the cached prefix**. Cache regeneration events are rare but huge; a
   prefix-stability checker (timestamps, reordered tool defs, rewritten history) is more
   valuable than micro-optimising tool definitions, which are already 98–99% cached.
5. **Make compaction monotonic**. The top session grew 588×; compaction that re-injects
   full summaries or reorders history can cost more than it saves.
6. **Model routing by request kind**: cheap/fast model for `title`, `search`, maybe
   `tool_result`; stronger model for `main`/planning/edits. Measure end-to-end success, not
   just cost per request.
7. **Subagent accounting**: 236 `search` requests cost $2.54 and inject 1M result tokens.
   Treat subagent traffic as a first-class budget line.

### 3.2 Experiments the tool can run today

Tag every run with the experiment dimensions:

```bash
aap run --meta harness=opencode --meta model=deepseek-flash \
        --meta task=fix-bug --meta run=flash-1 opencode

aap run --meta harness=claude-code --meta model=claude-sonnet \
        --meta task=fix-bug --meta run=sonnet-1 claude
```

Then compare:

```bash
aap compare --by harness --since 30
aap compare --by meta.task --since 30
aap compare --by model --project /path/to/repo --since 30
aap compare --by kind
aap compare --by harness --json > experiment.json
```

Add the benchmark verify tag (`aap tag <session> verify=pass|fail`) so cost is never
compared without task success. `aap check --baseline … --current …` already gates CI.

Recommended experiment set:

| #   | Question                                    | Design                                                       | Primary metrics                                       |
| --- | ------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------- |
| 1   | Does flash handle this task as well as pro? | Same 5 tasks, 3 runs each, `meta.task`, `meta.run`, `verify` | success rate, cost/task, tokens/task, tool calls/task |
| 2   | Does the harness matter?                    | opencode vs Claude Code vs pi on the same tasks              | success, wall time, cost, result tokens               |
| 3   | Do hooks help?                              | `aap run` vs `aap run --hooks` on the same tasks             | result tokens, total tokens, success                  |
| 4   | Does read caching help?                     | baseline vs observation-cache variant                        | repeated reads, result tokens, cost/task              |
| 5   | Is 1h cache worth it?                       | 5m vs 1h TTL on tasks with idle gaps                         | cache writes, cache reads, total cost                 |
| 6   | Does subagent offload pay?                  | inline search vs `task` subagent                             | cost, latency, success, context growth                |
| 7   | Model routing by kind                       | one model vs cheap-model-for-search/title                    | cost/task, success, latency                           |

### 3.3 Measurement rules

- Compare **cost/request**, **tokens/request**, **tool calls/request** and **result
  tokens/task** — not raw totals; session length varies wildly.
- Control the task (`meta.task`) and the harness (`meta.harness`); otherwise the comparison
  is confounded by project and date (visible in §2.2).
- Always include success (`verify=pass|fail`) and at least 3 runs; use the existing
  bootstrap/Cohen's d machinery in `benchmarks/` for distributions.
- Report cache hit rate and cache-write tokens; a cheaper model with poor cache use can
  lose on total cost.
- Treat `$0` as missing data, not free usage.

---

## 4. Competitor scan and what to borrow

| Tool                                              | What it does well                                                                                                                                       | What aap should borrow (in scope)                                                                                                                                       | Priority |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| **ccusage**                                       | Unified daily/weekly/monthly/session reports across 19 CLIs; `--since/--until/--last`; JSON; compact tables; `unpricedModels`; 5-hour blocks/statusline | `aap usage` (period totals), `aap top` (live), `--last` alias, explicit unpriced models in JSON (partly done via `cost_source`/`pricing check`), statusline integration | P1       |
| **Langfuse / Phoenix**                            | Nested traces, sessions, prompt versioning, evals, annotations, self-hosted OTel                                                                        | Trace timeline/replay; prompt/session diff; annotation/tag UI; optional OTLP export                                                                                     | P1/P2    |
| **LangSmith / Braintrust**                        | Datasets, experiments, scorers, CI gates                                                                                                                | Task-tagged repeated runs; success + cost comparison; use existing `aap check` as the CI gate; add a GitHub Action                                                      | P1       |
| **Helicone / Portkey**                            | Gateway, budgets, rate limits, cache analytics                                                                                                          | Local budget warnings, per-project/model spend, cache health; **do not** become a gateway                                                                               | P1       |
| **LangWatch**                                     | Coding-agent tool spans, per-PR/team cost, MCP history                                                                                                  | Branch/PR attribution; harness comparison; MCP historical queries (already have)                                                                                        | P2       |
| **OpenLIT / OTel GenAI**                          | OTel-native coding-agent monitoring, model comparison (OpenGround)                                                                                      | Opt-in OTLP/JSONL export; keep local-first and no telemetry by default                                                                                                  | P2       |
| **AgentOps**                                      | Session replay across frameworks                                                                                                                        | “Replay this session” view on the request timeline                                                                                                                      | P2       |
| **Claude Code `/cost`, `/context`; Cursor usage** | In-agent cost/context visibility                                                                                                                        | MCP `session_cost`, `context_status`, `get_advice`; statusline                                                                                                          | P1       |
| **ccusage source coverage**                       | 19 agent log adapters                                                                                                                                   | Keep a narrow, first-class set; expose a config-driven adapter interface rather than baking in more agents                                                              | P2       |

Positioning reminder: these are observability/eval platforms or gateways. aap is a
**local profiler**. Borrow the useful view or workflow, not the deployment model.

### 4.1 What was implemented from that scan

| Borrowed idea                            | Status                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| ccusage-style period/model spend summary | **Done:** `aap usage [--days N] [--json]`                                                                           |
| Setup/health diagnostics                 | **Done:** `aap doctor` (config, storage, permissions, port, index, pricing, capture, agents)                        |
| Unpriced-model visibility                | **Done:** `aap pricing check`, `cost_source`, `aap health` data-quality issues                                      |
| Coding-agent issue detection             | **Done:** `aap health`, `GET /sessions/:id/health`, MCP `session_health`, session-page health panel                 |
| Model/harness aggregate comparison       | **Done in CLI/API/MCP:** `aap compare --by …`, `GET /compare`, MCP `compare_groups` (session-vs-session UI removed) |
| Statusline / live `top` view             | **Pending**                                                                                                         |
| Single-file HTML `report`                | **Pending**                                                                                                         |
| Cross-session `advise`                   | **Done:** `aap advise`, `GET /advice`, MCP `get_advice`, dashboard “Top fixes”                                      |
| Budget alerts                            | **Pending**                                                                                                         |
| Trace replay / prompt-version diff       | **Pending**                                                                                                         |
| OTel/JSONL export                        | **Pending, opt-in only**                                                                                            |
| GitHub Action around `aap check`         | **Pending** (CLI exists)                                                                                            |

The rest of the scan remains a backlog, not a promise. The rule is still “measure,
then borrow the view/workflow; don’t turn the profiler into an observability platform”.

---

## 5. Prioritized next steps

### P0 — finish the foundation

- `aap demo` (bundled redacted traces); `aap doctor` now exists.
- Make `aap run` auto-start `aap serve` and print the exit receipt.
- ~~Introspection v2~~ — removed; use `aap mcp` + `aap health`.
- Remote-bind token auth + file permissions (0700/0600) + `SECURITY.md`/threat model.
- Surface parse health (`zstd`, aborted, no-model) in `/search/status`; `aap health` now does it per session.

### P1 — the analysis loop

- ~~`aap advise` / `GET /advice` / MCP `get_advice`~~ — done; it now aggregates
  `aap health` issues across sessions, including data-quality advice.
- `aap top` (live view) and `aap report <session|range>` (single-file HTML).
- Comparison filters: `--task`, `--harness`, `--model`, `--since/--until` (aggregate CLI/API only).
- Cache-health score: cache hit, cache writes, regenerations, idle-gap TTL break-even.
- GitHub Action for `aap check` with a PR comment (cost/tool-call/context regressions).

### P2 — depth and shareability

- Trace timeline/replay and request diff (prompt prefix, tools, cache breakpoints).
- OTel/JSONL export (opt-in, local collector only).
- Statusline command and a budget alert (local notification, never blocking).
- Prompt-cache prefix fingerprinting and a “what changed” explanation.
- Embeddings/hybrid search only after dogfooding shows lexical misses.
- Model routing experiment support (per request-kind policy) — measure, don't auto-apply.

---

## 6. Command cheat sheet for model/harness work

```bash
# What did I spend, by model / harness / kind / project?
aap compare --by model
aap compare --by harness --since 30
aap compare --by kind
aap compare --by project --since 90
aap compare --by meta.task --since 30

# Same project, both models, same period
aap compare --by model --project ~/Projects/my-repo --since 30

# Machine-readable for a notebook or CI
aap compare --by model --json > model-comparison.json
curl 'http://localhost:8080/compare?by=harness&since=30'

# Health and spend
aap health
aap health <session-id>
aap health --json
aap usage --days 7
aap doctor

# Cost coverage and data quality
aap pricing check
aap pricing suggest claude-sonnet-4-20250514

# Tag experiments at launch
aap run --meta harness=opencode --meta model=deepseek-flash \
        --meta task=fix-bug --meta run=flash-1 opencode
aap tag <session> verify=pass
```

MCP tools for an agent:

- `session_health({ id })`
- `compare_groups({ by: "model", sinceDays: 30 })`
- `compare_groups({ by: "harness" })`
- `compare_groups({ by: "kind", project: "my-repo" })`

---

## 7. Caveats

- The local corpus is mostly **one harness** (`opencode`) and **two DeepSeek models**. It
  cannot answer “opencode vs Claude Code” yet; that requires labelled runs.
- Costs are estimates. Provider-reported cost is preferred when available, but the local
  corpus had none; all figures use the bundled DeepSeek peak/off-peak conservative rates.
- `deepseek-v4-pro` and `deepseek-flash` are used in different periods and projects. The
  within-project tables reduce, but do not eliminate, the confound.
- `tool_result` is a request-kind label for post-tool turns, not a separate agent loop;
  interpret it as “the model turn that consumes tool output”.
- Long-tail latency (one request at 77,767 s) skews averages; use medians for latencies
  when comparing harnesses.

---

## 8. Recommended next experiment (small, high signal)

1. Pick 3 tasks already used in `benchmarks/`.
2. Run each task 3× with `opencode + deepseek-flash` and 3× with `opencode + deepseek-v4-pro`,
   tagging `harness`, `model`, `task`, `run`.
3. Tag `verify=pass|fail` after scoring.
4. Compare `--by model --project <fixture>` and `--by meta.task`.
5. Report: success, cost/task, tokens/task, tool calls/task, result tokens/task, wall time.
6. Only then decide whether routing (flash for search/title/tool-result, pro for main) is
   worth building.
