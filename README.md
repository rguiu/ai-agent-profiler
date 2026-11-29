# AI Agent Profiler

A **local-first profiler for AI coding agents** — read-only by default, with an
optional shell-level filter layer that reduces tool output before it enters context
(via PATH hooks — see [hooks](./src/hook/)).

It sits as a transparent proxy between a coding agent (Claude Code, opencode) and an
LLM provider (Anthropic, OpenAI-compatible) and records high-fidelity traces of every
interaction — so you can measure how the agent uses tools, files, context, and models.

It is a **performance profiler for autonomous coding agents** — not an observability
dashboard, not an enterprise proxy. See [`VISION.md`](VISION.md).

On top of profiling, there are **shell hooks** that filter tool output before it
enters context — `git status`, `grep`, `ls`, `find`, `node --test`, `npm test`.
Unlike request rewriting (which destroys the provider's prompt cache), hooks never
touch the API request body. Install them with `aap hook install` and put
`~/.aap/bin` on your `PATH` (see
[Shell hooks](#shell-hooks-tool-output-filtering)).

**Live demo:** explore real captured sessions in a static, read-only clone of the
dashboard — no install required: **https://rguiu.github.io/ai-agent-profiler/**
(sample data from two DeepSeek/opencode benchmark sessions; paths and credentials redacted).

## How it works

Point your agent's provider base URL at the profiler and use it normally — no wrapper,
no special command:

```
aap serve            # terminal 1: proxy + read API
aap route --write    # once: routes claude/opencode/pi config files, and ollama's launcher
claude               # terminal 2: just use the agent
```

The profiler streams traffic through untouched, tees a copy to append-only trace files,
and indexes metadata in SQLite. Metrics are computed off the hot path so token streaming
stays unbuffered. See [`ARCHITECTURE.md`](ARCHITECTURE.md).

Sessions are attributed from the request itself: Claude Code advertises its own session
id (`x-claude-code-session-id`) and opencode advertises its root session
(`x-opencode-session`, plus the current child in `x-opencode-session-id`), which the
proxy records, and the working directory is
recovered off the hot path from the `<env>` block in the system prompt. `aap route` is
only a config writer — it edits `~/.claude/settings.json`, `~/.config/opencode/opencode.json`
and `~/.pi/agent/models.json`, the files those agents already read, and `aap route --undo`
restores them. opencode's patch also carries the built-in `ollama-cloud` provider: it
resolves a model id to a provider that must exist in its own config, so without that
entry `ollama-cloud/<model>` — a model opencode knows from its catalog — is sent
straight to ollama.com and the run is real but untraced. Clients that advertise no
session id (pi, the Ollama CLI) are grouped per client and split after
`[sessions].idleTimeoutMs` of silence. Direct clients of the Ollama endpoint are
recorded as `unattributed-ollama-…`: the generic `x-aap-client` / `x-aap-session`
headers are not used there, so an unrelated app's name never becomes an AAP
session. None of this metadata is ever sent to the LLM.

`ollama launch <agent>` is the exception: it ignores those config files, because at
launch time it hands the agent an inline config whose base URL is `OLLAMA_HOST + "/v1"`
(which also overrides the opencode/pi entries `aap route` writes). Routing it means
setting the environment for the `ollama` process, so `aap route --write ollama` adds a
marked block to `~/.zshrc` (or `~/.bashrc`) that defines a small `ollama` function:
`launch` runs with `OLLAMA_HOST` pointed at the proxy, everything else — notably
`ollama serve`, which uses `OLLAMA_HOST` as its bind address — runs untouched. The same
block exports `OLLAMA_BASE_URL` (the proxy's `/v1`), because clients that build the HTTP
request themselves rather than going through `ollama launch` read that variable instead,
and it cannot disturb the daemon's bind address. Re-open the shell after writing, and
`aap route --undo` removes only that block.

The `env` block `aap route` writes also carries the Claude Code optimisations
that used to be launcher-only: `ENABLE_TOOL_SEARCH` (deferred tool schemas —
first-party Anthropic only), `CLAUDE_CODE_AUTO_MODE_SERVER=0` (off first-party
Anthropic) and, with `aap route --write --cache-1h`, Claude Code's native one-hour
prompt-cache TTL. Values you already export are respected; the same gating lives
in `src/routing/claude-env.ts`.

## Features

- Transparent, byte-faithful HTTP(S) proxy — never modifies requests.
- Per-session raw trace capture (requests, responses, streaming, timing) with secret redaction.
- Token, latency, cost, and tool metrics derived from raw traces (`aap parse`).
- **Cost resolution** — uses a dollar cost returned by the provider when available,
  then explicit `[pricing]` rates, then a bundled catalogue (Claude, DeepSeek,
  common OpenAI models); `aap pricing check` finds unpriced models.
- Read API + a dark-mode web dashboard at `/ui`.
- Insights: tool usage, repeated tool calls, context growth, tool-result **token
  amplification**, and **context composition** (system-prompt size, tool-definition
  tokens, duplicated totals).
- **Prompt-cache awareness** — captures provider cache-hit tokens so findings reflect real cost.
- **Message-stack breakdown** — per-request context split by role (system/user/assistant/tool).
- **Request-kind classification** — labels each call (user turn, file-search subagent, recap, compaction, title-gen…) and breaks out the cost of non-user, agent-initiated traffic. See [`docs/REQUEST-KINDS.md`](docs/REQUEST-KINDS.md).
- **Command-usage analysis** — which shell programs run through `bash`, how often, by category.
- **Recommendations** — actionable findings per session (repeated reads, redundant calls,
  high amplification, context duplication, inefficient search→read).
- **Session health** — deterministic issue detection per session: cache regenerations and cold prefixes, low cache hit, request/transport errors, unpriced or model-less requests, unknown formats, missing usage, tool error loops, context growth and repeated reads. Available in `aap health`, the session page, `GET /sessions/:id/health`, and MCP `session_health`.
- **Advice** — cross-session priorities (`aap advise`, `GET /advice`, MCP `get_advice`) rank the same issues by severity and prevalence, so the answer to “what should I fix first?” is evidence-backed.
- **Export & compare** — session reports as Markdown/JSON; aggregate comparison by `model`, `client`/`harness`, `provider`, `project`, request `kind`, or any `meta.<tag>` (`aap compare --by …`, `GET /compare`, MCP `compare_groups`).
- **Resilient capture** — gzip/br/deflate/zstd response bodies, streamed or buffered.
- **Persistent engineering memory** — a local full-text index (SQLite FTS5) over every
  prompt, response, tool call, file edit, shell command, and error the proxy has seen.
  Search it from the dashboard (`/ui` → Search), the CLI (`aap search`), REST
  (`/search`), or agent-facing MCP tools (`search_history`, `search_edits`,
  `search_errors`, `find_previous_fix`, `recall_session`). `aap import` also pulls
  agent-native transcripts (Claude Code `~/.claude/projects`, opencode's local DB)
  into the same index, covering sessions that never went through the proxy.
- **MCP server** (`aap mcp`) — tools exposing the profiler's data for agent self-introspection.
- **Benchmark framework** — reproducible fixtures with verifiable outcomes, statistical
  validation (bootstrap confidence intervals, Cohen's d, Benjamini-Hochberg correction),
  and version-controlled regression thresholds that gate CI.

See [`ROADMAP.md`](ROADMAP.md) for what's next.

## Dashboard

![AI Agent Profiler dashboard](docs/dashboard.png)

![AI Agent Profiler session detail](docs/dashboard_session.png)

## Installation

Requires **Node 20+**.

### npm (recommended)

```bash
npm install -g ai-agent-profiler
aap install           # seeds ~/.aap/config.toml, creates ~/.aap/data/
```

`aap install` is safe to re-run — it never overwrites existing config. If the
bundled example config has new fields, they are appended with a comment so you
can review them.

### From source

```bash
git clone <repo-url> ai-agent-profiler && cd ai-agent-profiler
npm install
npm run build
npm link              # puts `aap` on your PATH (or: npm install -g .)
aap install           # seeds ~/.aap/config.toml
```

### Manual config

```bash
mkdir -p ~/.aap
cp config.example.toml ~/.aap/config.toml   # edit providers / pricing / storage.dir
```

`aap` resolves config in this order: `$AAP_CONFIG` → `~/.aap/config.toml` →
`./config.toml`.

> Tip: set `storage.dir` to an absolute path (e.g. `~/.aap/data`) so captured
> data lives in one place regardless of where you start `aap serve`.

## Usage

```
aap install           # first-run: seeds ~/.aap/config.toml (safe to re-run)
aap serve             # start the proxy + read API (prints a line per request)
aap route --write     # point claude/opencode/pi configs and ollama's launcher at the proxy
                      #   then just run: claude / opencode / ollama launch opencode
aap route --undo      # restore the backed-up originals
aap parse [--all]    # derive token/cost/tool metrics from captured traces
aap pricing          # inspect the cost model (list | check | suggest)
aap usage [--days N] # daily/model spend summary
aap health [id]      # session health and issue detection (cache, errors, harness)
aap advise           # cross-session priorities (what to fix first)
aap doctor           # check config, storage, port, agents and parse health
aap index [--all]    # build the full-text search index from captured traces
aap import           # import agent-native transcripts (Claude Code, opencode) into search
aap search <query>   # search past prompts/responses/tools/errors (--errors, --file, --kind)
aap sessions         # list captured sessions (aap sessions rm <id> to delete)
aap commands         # break shell commands down by token cost
aap tag <id> k=v     # tag a session with metadata (e.g. verify=pass)
aap export <id>      # export a session report (Markdown; add --json for JSON)
aap compare <ids>    # compare sessions, or --by model|client|harness|kind|project|meta.task
aap check --baseline <tag> --current <tag>  # check regression thresholds (exit 0/1)
aap hook install     # install shell hooks for tool output filtering
aap mcp              # start an MCP server (stdio) for agent self-introspection
aap config           # print the resolved configuration
```

Inspect captured data over HTTP (same port as the proxy):

```
GET /ui                        # web dashboard (also at /)
GET /stats                     # totals: sessions, requests, tokens, cost
GET /sessions                  # sessions with rolled-up metrics
GET /sessions/:id              # session detail with its requests + analysis
GET /sessions/:id/health        # deterministic health/issues for one session
GET /requests/:id?events=1     # request detail + raw trace events
GET /requests/:id/messages     # per-message context breakdown (roles, sizes)
GET /tools                     # global tool-usage totals
GET /commands                  # shell-command breakdown (?session=<id> to scope)
GET /search?q=...              # full-text search over indexed traces (&kind=&file=&errors=1)
GET /search/status             # index health: requests indexed, chunks, failures
GET /health                    # ok + live inflight/queued request counts
GET /_control/inflight         # what the proxy is holding right now, oldest first
```

Open **`http://localhost:8080/ui`** for the dashboard.

### opencode + DeepSeek

DeepSeek is OpenAI-compatible. Add it to your `aap` config:

```toml
[providers.deepseek]
upstream = "https://api.deepseek.com"
```

Cost works out of the box: if the provider returns a dollar cost on the response
(some OpenAI-compatible gateways, e.g. OpenRouter, do), that value is used.
Otherwise the profiler computes an estimate from an explicit `[pricing."<model>"]`
entry, or falls back to a bundled catalogue (Claude, DeepSeek, common OpenAI
models). Add an entry to override the estimate or price a private model:

```toml
[pricing."deepseek-chat"]
inputPerMTok = 0.435
outputPerMTok = 0.87
```

Run `aap pricing list` to see the bundled rates, and `aap pricing check` to find
models with unpriced requests. Set `[cost] builtin = false` (or
`AAP_COST_BUILTIN=0`) to disable the fallback.

Then route opencode's config once and launch it normally:

```
aap serve                       # terminal 1
aap route --write opencode      # once
opencode                        # terminal 2, from your project
```

`aap route --write opencode` writes each configured provider's `baseURL` into
`~/.config/opencode/opencode.json`. opencode still supplies the API key itself; the
proxy only forwards it and redacts it from stored traces. If a provider's base path
isn't `/v1`, set `apiPath` on its `[providers.<name>]` entry.

opencode 2.x may attach to a shared background service (`opencode serve --service`)
that keeps the config and environment of whichever launch started it, so the new
launch's routing and chosen model can be silently ignored. `aap route` warns when it
detects such a service, or an `OPENCODE_CONFIG_CONTENT` in the current environment
(either one overrides the config file). If routing seems ignored, stop it from a
clean shell:

```
opencode service stop
```

**Token & cost capture.** OpenAI-compatible providers omit the `usage` block from
streaming responses unless the request opts in, which otherwise leaves token counts —
and therefore cost — unrecoverable. The proxy automatically injects
`stream_options.include_usage` on streaming chat-completions for OpenAI-format
providers (`openai`, `deepseek`), so usage is always recorded on **every** request.
Pricing lookup is tolerant of a `provider/` prefix and
case, so a reported model like `deepseek/deepseek-chat` still resolves to the
`deepseek-chat` table above. Cost precedence is: **provider-reported cost** (if
the response carries `usage.cost` / `total_cost`), then an explicit `[pricing]`
entry, then the bundled catalogue. If usage is genuinely absent, tokens and cost
stay `null` (never faked as `$0`) so a broken capture is visible.

### Ollama (local proxy)

Ollama's CLI talks to a daemon over its native API. Point the profiler's Ollama
upstream at your **local Ollama daemon** on `127.0.0.1` — not `ollama.com` — so the
daemon handles model routing and (for cloud models) authentication:

```toml
[providers.ollama]
upstream = "http://127.0.0.1:11434"
```

Then start the daemon, route `ollama launch`, and use it normally:

```
ollama serve                    # local daemon on 127.0.0.1:11434
aap serve                       # terminal 1
aap route --write ollama        # once; then re-open the shell
ollama launch opencode          # terminal 2 — traffic goes through the profiler
```

`aap route --write ollama` adds a scoped `ollama` function to your shell profile, so
`launch` runs with `OLLAMA_HOST` pointed at the proxy while `ollama serve` and other
subcommands keep their own bind address. The same block exports `OLLAMA_BASE_URL` at the
proxy's `/v1`, which is how clients that make the HTTP call themselves are routed as
well. This works for both local models and cloud
models (`*:cloud`) — the daemon relays cloud requests to `ollama.com` and authenticates
via `~/.ollama/id_ed25519`. Pointing the upstream directly at `https://ollama.com`
returns **401** (the CLI sends no cloud credentials to what it treats as a local
daemon). See [Ollama specifics](#ollama-specifics) below for attribution and parsing
caveats.

#### `ollama launch` for pi and opencode

`ollama launch` ignores the config files above: it builds the agent's inline config
from `OLLAMA_HOST` at launch time, which also overrides the opencode/pi entries
`aap route` writes. `aap route --write ollama` handles that by adding the scoped
`ollama` function to your shell profile (see [How it works](#how-it-works)):

```
aap route --write ollama   # once; then re-open the shell
ollama launch opencode     # traffic goes through the profiler
```

- Requires `[providers.ollama]` pointing at your local daemon (`ollama serve`); no
  `OLLAMA_API_KEY` is needed because the daemon authenticates cloud models itself.
- The function is scoped to `launch`, so `ollama serve` keeps its own bind address.
- `ollama launch claude` is not routed this way; use opencode or pi for Ollama models.

### Providers & known issues

`aap` redirects each agent's provider base URL through the proxy. How that redirect
works — and its caveats — differ per provider:

| Provider      | Routing                                                                                                                                                                          | Known issues                                                                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Anthropic** | `~/.claude/settings.json` `env.ANTHROPIC_BASE_URL` → `/anthropic`                                                                                                                | —                                                                                                                                                              |
| **OpenAI**    | `~/.claude/settings.json` `env.OPENAI_BASE_URL` → `/openai`                                                                                                                      | —                                                                                                                                                              |
| **DeepSeek**  | opencode only, via `~/.config/opencode/opencode.json`                                                                                                                            | Not routed for non-opencode agents (no base-URL env). Base path is `/v1`; set `apiPath` if different.                                                          |
| **Bedrock**   | Host-based `/model/...` (no provider path); `aap route` writes `ANTHROPIC_BEDROCK_BASE_URL` with `[providers.bedrock]`                                                           | Requires SigV4 re-signing, so AWS creds / `AWS_PROFILE` must be available to `aap serve`. Sessions are attributed by Claude Code's `x-claude-code-session-id`. |
| **Ollama**    | Host-based `/api/...` and `/v1/...` (no provider path); `aap route --write ollama` scopes `OLLAMA_HOST` to `ollama launch` and exports `OLLAMA_BASE_URL` for direct HTTP clients | See below.                                                                                                                                                     |

#### Ollama specifics

- `OLLAMA_HOST` accepts only scheme+host+port (no path), so those requests can't carry
  a `/<session>/` prefix. They are attributed by the agent's own session header when it
  sends one (Claude Code, opencode); pi and the Ollama CLI send none, so their traffic
  is grouped per client and split after `[sessions].idleTimeoutMs`.
- `ollama launch <agent>` builds the agent's base URL from `OLLAMA_HOST` when it starts,
  overriding the provider entries `aap route` writes for opencode/pi. That is why
  `aap route --write ollama` writes a shell function instead of a config file, and why
  the block is scoped to `launch`: `ollama serve` reads `OLLAMA_HOST` to pick its bind
  address and must keep using its own.
- A client that builds the HTTP request itself never runs `ollama launch`, so
  `OLLAMA_HOST` alone would not reach it. The block therefore also exports
  `OLLAMA_BASE_URL` at the proxy's `/v1`; any HTTP client that honours that variable is
  traced with no wrapper and no per-command prefix. The Ollama CLI ignores it, so
  `serve`/`pull`/`run` are unaffected.
- `aap route` writes the loopback form (`127.0.0.1`) even when `[server].host` is a
  wildcard (`0.0.0.0`), because a bind address is not something an agent can dial.
- The daemon streams newline-delimited JSON labelled `application/json` (not
  `x-ndjson`); `aap` detects and parses it. Token usage comes from
  `prompt_eval_count`/`eval_count`; Ollama reports no cache tokens.

### When requests seem to hang

If an agent reports a call hanging, or requests are captured but the model is
never called, the proxy is holding them somewhere. Ask it directly instead of
restarting:

```bash
curl -s localhost:8080/health | jq
curl -s localhost:8080/_control/inflight | jq
```

`/health` gives the summary: `inflight`, `queued`, `oldestQueuedMs`, and the
same numbers per provider. `/health` returning `inflight` at `maxConcurrent`
with `queued` above zero is the state that looks like "aap accepted my request
but never called the model": every slot is taken, so new requests wait.

`/_control/inflight` lists what is held, oldest first, with the phase:

| phase        | meaning                                                                |
| ------------ | ---------------------------------------------------------------------- |
| `queued`     | waiting for a provider slot — check `maxConcurrent` in `[throttle]`    |
| `connecting` | TCP/TLS handshake to the upstream hasn't finished                      |
| `upstream`   | connected and streaming; `streamingMs` is how long it has been running |
| `finishing`  | being torn down (client gone, timeout, or error)                       |

`aap serve` also prints a `[throttle] queueing …` line when a request has to
wait, and a `[proxy] upstream connect timeout after …` line when a handshake is
abandoned. Raise `[throttle] maxConcurrent` when several agents share one proxy,
and lower `[server] connectTimeoutMs` if a flaky network leaves handshakes
hanging.

### Self-introspection via MCP

`aap mcp` starts a stdio MCP server so an agent can query its own captured behaviour —
"which requests cost the most?", "which file did I read most often?". It also exposes
the search index as memory tools, so an agent can ask "have we solved anything similar
before?" instead of re-exploring the repository:

- `search_history("ZMQ port race")` — full-text over prompts, responses, tools, errors
- `search_edits(file="src/store.py")` — past edits touching a file
- `search_errors("NullPointerException")` — past failures
- `find_previous_fix(symbol="TCPStore")` / `recall_session(query=...)` — relevant past
  sessions, grouped with sample snippets (summaries + links, never raw transcripts)

Add it to `opencode.json`:

```json
{
  "mcp": {
    "aap": { "type": "local", "command": ["aap", "mcp"], "enabled": true }
  }
}
```

## Shell hooks (tool output filtering)

Path-based wrappers in `~/.aap/bin/` that filter tool output before it enters the
agent context. Never touches the API request body or the prompt cache.

```
aap hook install          # install 8 wrappers (git, ls, grep, node, find, cat, npm, cargo)
echo 'export PATH="$HOME/.aap/bin:$PATH"' >> ~/.zshrc   # or ~/.bashrc
aap hook status           # show installed hooks
```

Open a new shell, and the wrappers are active for every command in that shell. They
filter output:

- **git** — `status` (short), `diff` (tail -80), `log` (oneline -15), `show` (stat)
- **node** — `--test` strips passing tests, keeps failure details + diagnostics
- **npm** — `test`/`run build`/`run lint`/`run typecheck` → errors only, tail -10 on failure
- **cargo** — `test`/`build`/`check` → errors and failures only
- **grep/rg** — tail -40 lines
- **ls, find, cat** — truncated output (head -40 / head -60)

## Cache maintenance

**1h cache TTL (via `--cache-1h`).** Claude Code always requests the 5-minute
cache. Costs 2× input on write vs 1.25× for 5m but survives 12× longer — wins when
idle gaps fall between 5 min and 1 hour. Write it into Claude Code's own settings:

```
aap route --write --cache-1h claude
```

That sets `promptCacheTtl` and `subagentPromptCacheTtl`, so the request bytes stay the
client's own and subagents, compaction and title requests match the main conversation.
`aap route` leaves an already-routed client untouched, so run `aap route --undo` first
if you routed it before enabling the TTL.

This is the only proxy-level optimization. An earlier effort to rewrite request
bodies (stripping tools, summarising history, collapsing system prompts) was found
to be counterproductive on cached providers — any edit to the byte prefix forces an
expensive cache rebuild. The design is documented for reference:

- [`docs/optimization/FINDINGS.md`](docs/optimization/FINDINGS.md)
- [`docs/optimization/STRATEGIES.md`](docs/optimization/STRATEGIES.md)
- [`docs/agents/anthropic.md`](docs/agents/anthropic.md), [`docs/agents/deepseek.md`](docs/agents/deepseek.md)

## Benchmarks

`benchmarks/` contains a corpus of small, self-contained fixtures (each with a planted,
verifiable bug) and a runner that executes the same tasks through an agent, tagged for
profiling.

### What you can compare

| Scenario                 | Why                                                                         | How                                                                                                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Agent A vs Agent B**   | opencode vs Claude Code — which solves tasks faster/cheaper?                | `./benchmarks/run.sh opencode --fixture task-queue --tag opencode` then `./benchmarks/run.sh claude --fixture task-queue --tag claude`, then `aap compare --run opencode --run claude` |
| **Optimization on/off**  | Does stripping tools or enabling progressive loading improve cost?          | Run baseline + experiment with different `--tag` names, compare with `aap check --baseline baseline --current experiment`                                                              |
| **Model comparison**     | Haiku vs Sonnet — is the cheaper model good enough?                         | Same agent, different `ANTHROPIC_MODEL` env var per run, tagged separately                                                                                                             |
| **Release over release** | Did v2.0 regress from v1.0 on the same tasks?                               | Tag baseline sessions with `--tag v1.0`, re-run on new version with `--tag v2.0`, then `aap check --baseline v1.0 --current v2.0`                                                      |
| **CI regression gate**   | Block PRs that degrade agent cost or success rate beyond allowed thresholds | `aap check --baseline <tag> --current <tag>` exits 0/1 based on `benchmarks/regressions.toml` thresholds                                                                               |

```
aap serve
./benchmarks/run.sh opencode --fixture task-queue --tag baseline
aap sessions           # find the runs
aap compare --run baseline     # side-by-side comparison
```

### Statistical validation

Compare distributions (not single points) with bootstrap confidence intervals and
non-inferiority tests:

```
node benchmarks/validate.mjs --baseline baseline --optimized optimize
```

Reports cost savings with 95% CI, quality non-inferiority, Cohen's d effect sizes,
and Benjamini-Hochberg correction for multiple comparisons.

### Regression guards

Version-controlled thresholds in `benchmarks/regressions.toml` define acceptable bounds
per metric (cost +10%, success rate −5pp, etc.). Gate CI against regressions:

```
aap check --baseline <tag> --current <tag>       # exit 0/1
```

### Agent registry

Add agents to `benchmarks/agents.toml` — no code changes needed:

```toml
[my-agent]
binary = "my-agent"
invoke = "-p --auto"
env = { API_KEY = "<your-api-key>" }
```

See [`benchmarks/README.md`](benchmarks/README.md) and
[`docs/validation-architecture.md`](docs/validation-architecture.md).

## Development

Requires Node 20+.

```
npm install
npm run dev -- <command>   # run the CLI via tsx, e.g. npm run dev -- sessions
npm test                   # vitest
npm run typecheck          # tsc --noEmit
npm run lint               # eslint
npm run format             # prettier --write
npm run build              # compile to dist/
```

The proxy uses Node's native `http`/`https` for byte-faithful streaming; the SQLite index
uses `better-sqlite3`. Source is under `src/` (proxy, capture, store, parse, recommend,
api, ui, cli); the web dashboard is plain HTML/CSS/JS in `web/`.

## Documentation

- [`VISION.md`](VISION.md) — why the project exists.
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — how it is designed and why.
- [`ROADMAP.md`](ROADMAP.md) — what is done and what comes next.
- [`docs/REQUEST-KINDS.md`](docs/REQUEST-KINDS.md) — how requests are classified (user turn vs subagent/recap/compaction/title) and the detection signals.
- [`docs/optimization/FINDINGS.md`](docs/optimization/FINDINGS.md) — what we tried to optimize, why it doesn't beat the cache, and where gains might still exist.
- [`docs/optimization/STRATEGIES.md`](docs/optimization/STRATEGIES.md) — per-strategy catalogue and cache-safety table.
- [`docs/validation-architecture.md`](docs/validation-architecture.md) — full validation & benchmark architecture: fixtures, statistical tests, regression guards, agent adapters, anomaly tracing, budgets, HITL scoring.
- [`docs/CACHE-BENCHMARK-METHODOLOGY.md`](docs/CACHE-BENCHMARK-METHODOLOGY.md) — how the byte-prefix cache works, TTL, cross-session warming, fair benchmark methodology.
- [`docs/agents/anthropic.md`](docs/agents/anthropic.md), [`docs/agents/deepseek.md`](docs/agents/deepseek.md) — per-provider caching and optimizer notes.
- [`docs/optimization/TODO.md`](docs/optimization/TODO.md) — future optimization roadmap (normalizePrefix, keep-alive, IASH; and why optimizeOnCold was abandoned).
- [`benchmarks/README.md`](benchmarks/README.md) — the benchmark corpus and runner.

## License

[MIT](LICENSE) © Raul Guiu
