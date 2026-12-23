# AI Agent Profiler

[![npm version](https://img.shields.io/npm/v/ai-agent-profiler.svg)](https://www.npmjs.com/package/ai-agent-profiler)
[![CI](https://github.com/rguiu/ai-agent-profiler/actions/workflows/ci.yml/badge.svg)](https://github.com/rguiu/ai-agent-profiler/actions/workflows/ci.yml)

A **local-first profiler for AI coding agents**. Point an agent at the proxy, use it
normally, and get raw traces, token/cost accounting, session health, and concrete fixes —
without sending prompts or keys anywhere.

It is a **performance profiler**, not an observability platform, not a gateway. See
[`VISION.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/VISION.md).

**Live demo:** <https://rguiu.github.io/ai-agent-profiler/> — sample sessions, no install.

## Quick start

```bash
npm install -g ai-agent-profiler

aap demo               # synthetic sessions: see the reports, no agent needed
aap install            # seed ~/.aap/config.toml and ~/.aap/data/
aap serve              # terminal 1: proxy + read API
aap route --write      # once: point claude/opencode/pi at the proxy
claude                 # terminal 2: use the agent normally
```

`aap demo` never touches your real data — it seeds `~/.aap/demo/` with two
synthetic sessions and prints the `AAP_CONFIG` commands to explore them.

Open **<http://localhost:8080/ui>**.

```bash
aap health             # what is wrong, per session
aap advise             # what to fix first, across sessions
aap usage --days 7     # spend by day/model
aap doctor             # install/config/agent diagnostics
```

## Screenshots

Screenshots use the synthetic `aap demo` dataset (generic paths, no captured sessions).

| Light                                                                                                              | Dark                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| ![Dashboard, light theme](https://raw.githubusercontent.com/rguiu/ai-agent-profiler/main/docs/dashboard-light.png) | ![Dashboard, dark theme](https://raw.githubusercontent.com/rguiu/ai-agent-profiler/main/docs/dashboard.png) |

_Dashboard: spend, cache, top fixes, session health and cache idle gaps._

![Sessions](https://raw.githubusercontent.com/rguiu/ai-agent-profiler/main/docs/sessions.png)

_Sessions: titles derived from the first prompt, compact timestamps, cost and cache._

![Session detail](https://raw.githubusercontent.com/rguiu/ai-agent-profiler/main/docs/dashboard_session.png)

_Session detail: health issues with request evidence, cost, request timeline and detail._

## What it gives you

- **Transparent proxy** — byte-faithful HTTP(S) passthrough; requests are never rewritten
  by default.
- **Raw traces** — per-session NDJSON with requests, responses, streaming, timing, and
  secret redaction. gzip/br/deflate/zstd supported.
- **Cost resolution** — use a provider-reported dollar cost when present, then explicit
  `[pricing]`, then a bundled catalogue (Claude, DeepSeek, common OpenAI models).
  `metrics.cost_source` tells you which was used; `aap pricing check` finds unpriced models.
- **Session health** — deterministic issues per session: cache regenerations and cold
  prefixes, low cache hit, request/transport errors, unpriced or model-less requests,
  unknown formats, missing usage, malformed client labels, tool error loops, context
  growth, repeated reads and result-token amplification.
- **Advice** — cross-session priorities ranked by severity and prevalence. Every item
  points at the sessions and requests behind it.
- **Aggregate comparison** — `aap compare --by model|client|harness|provider|project|kind|meta.<tag>`
  with cost/request, tokens/request, cache hit, tools, result tokens, errors and latency.
- **Dashboard** — web UI at `/ui` with light and dark themes; API at the same port.
- **Search / engineering memory** — FTS5 over prompts, responses, tools, edits, commands
  and errors, plus imported Claude Code/opencode transcripts.
- **MCP server** — `aap mcp` exposes sessions, health, advice, comparison and search to an agent.
- **Shell hooks** — optional PATH wrappers that trim noisy tool output before it enters
  context (`git`, `grep`, `ls`, `find`, `node --test`, `npm test`, …).
- **Benchmarks** — task fixtures, verify-and-score runs, statistical validation and
  regression thresholds (`aap check`).

## Installation

Requires **Node 22+**. zstd capture parsing needs Node 22.15+ (older Node falls back to
the previous behaviour).

### npm (recommended)

```bash
npm install -g ai-agent-profiler
aap install
```

If your global npm prefix is not writable, use a user prefix:

```bash
npm install -g --prefix "$HOME/.local" ai-agent-profiler
# then add $HOME/.local/bin to PATH
```

### From source

```bash
git clone https://github.com/rguiu/ai-agent-profiler.git
cd ai-agent-profiler
npm install
npm run build
npm link              # or: npm install -g .
aap install
```

`aap install` is safe to re-run. It creates `~/.aap/config.toml` and `~/.aap/data/` with
private permissions and never overwrites an existing config; new fields from the example
config are appended for review.

If the global install fails:

- `better-sqlite3` is a native module. Prebuilt binaries are downloaded on install; on a
  platform without one, install a C/C++ toolchain (`python3`, `make`, a C++ compiler)
  and re-run.
- With npm's strict script blocking (`strict-allow-scripts=true`), approve the native
  dependency's install script (`npm approve-scripts better-sqlite3`) or run
  `npm install --foreground-scripts` so the prebuild/compile step runs.
- `EACCES` on the global prefix: use the `--prefix "$HOME/.local"` form above.

`aap doctor` checks Node, config, storage, the port and the native database before you
start.

Config resolution: `$AAP_CONFIG` → `~/.aap/config.toml` → `./config.toml`.

> Tip: keep `storage.dir` absolute (e.g. `~/.aap/data`) so captured data lives in one
> place regardless of where `aap serve` starts.

## Usage

### Capture

```bash
aap serve                 # proxy + read API
aap route --write         # route agents through their own config files (no wrapper)
aap run <agent>           # or launch an agent with a pinned session: aap run claude
aap run --meta task=fix-bug --meta harness=opencode opencode
aap parse [--all]         # derive metrics from captured traces
aap index [--all]         # build the full-text search index
aap compress              # compress finished traces older than 7 days in place
aap import                # import Claude Code / opencode / Codex / Gemini transcripts
```

`aap route` edits the agents' existing config files and `aap route --undo` restores them.
`aap run` remains useful for pinned session ids, `--meta` tags, keep-alive and
non-Claude cache-TTL experiments. See [`ARCHITECTURE.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/ARCHITECTURE.md) for routing
details.

### Analyse and fix

```bash
aap health [session-id]   # per-session issues, score and request evidence
aap advise [--since N]    # what to fix first, across sessions
aap usage [--days N]      # daily/model spend
aap pricing [list|check|suggest]
aap top                   # live view of the newest session (--once, --json)
aap commands              # shell commands by token cost
aap sessions              # captured sessions
aap compare --by model    # aggregate model/harness/kind/project comparison
aap report <session-id>   # one self-contained HTML file (--out, --open)
aap export <session-id>   # Markdown/JSON session report
```

`aap health` is the fastest place to start: it tells you whether a session is healthy and
which requests demonstrate the problem. `aap advise` aggregates the same rules across
sessions, so you see “tool output amplification in 12 sessions” instead of one issue at a
time.

### Share and inspect

```bash
aap report <session-id>           # single-file HTML report (--out, --open)
aap export <session-id>           # Markdown (--json for JSON)
aap compare --by model --json     # machine-readable aggregate
aap search "zeta port race"       # search prompts/responses/tools/errors
aap mcp                           # stdio MCP server for an agent
aap statusline                    # one line for a shell prompt / status bar
aap config                        # print resolved config
aap --version
```

## Data hygiene

`aap` never deletes on its own — traces and sessions stay until you ask. When
the store gets large, compress the raw traces before deleting anything:

```bash
aap compress --dry-run                # show candidate requests and bytes saved
aap compress                          # compress finished traces older than 7 days
aap compress --older-than 30d         # only sweep month-old traffic
aap compress --level 19               # denser, slower pass
```

Raw traces are almost all request bodies (the replayed conversation history),
so they compress well — expect roughly 2–4×. Compression is lossless and
invisible to everything above it: the codec is detected from the file's magic
bytes on read, so `aap parse`, `aap index`, `aap search`, the dashboard and the
MCP `get_request` tool read a `.ndjson.zst` exactly like a plain `.ndjson`,
and `GET /requests/<id>?events=1` still returns the full event stream.

Only finished traces older than the cutoff are touched — a trace the proxy may
still be appending to is skipped — so it is safe to run while `aap serve` is
up. **Nothing runs it automatically:** `aap serve`'s background ticks only
parse, index and prune idle sessions, and `aap install` schedules nothing. The
7-day default is a sliding window, so every sweep leaves the most recent 7 days
plain, and those traces only become eligible as they age. Lower the cutoff if
you want a shorter plain tail (`--older-than 1d`, or `--older-than 0d` for
"everything finished"). To make it recurring, add one cron entry:

```cron
0 4 * * 1  aap compress --json >> ~/.aap/compress.log 2>&1
```

Then delete, once you are sure:

```bash
aap cleanup --dry-run                 # show what would go (nothing is deleted)
aap cleanup --older-than 90d          # sessions untouched for 90 days
aap cleanup --keep 200                # keep the 200 most recent sessions
aap cleanup --empty --orphaned        # zero-request sessions, stray trace files
```

The cleanup age default is 90 days, deliberately longer than Claude Code's
30-day transcript retention: whatever still exists is worth keeping. Deleting a
session also removes its trace files and its search-index chunks.

Upgrading note: traces compressed to `.ndjson.zst` can only be read by a build
that includes `aap compress`. Upgrade every install that points at the store
before compressing, or leave the old ones plain.

### What aap does and does not own

`aap` never writes to an agent's files and never copies them. There are two
independent stores:

| Data                                                                            | Written by                            | Kept by                                     |
| ------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------- |
| Raw traces (`~/.aap/data/traces`)                                               | aap's proxy (`serve`, `run`, `route`) | aap — forever, unless you run `aap cleanup` |
| The index (`aap.sqlite`, `search.sqlite`)                                       | aap                                   | aap — forever, unless you run `aap cleanup` |
| Agent transcripts (`~/.claude/projects`, `~/.codex/sessions`, opencode's DB, …) | the agent                             | the agent. **aap does not copy them.**      |

`aap import` reads those transcripts once and stores extracted text chunks in
`search.sqlite`. It does not keep the source file, so if the agent later
deletes it, `aap` cannot restore it. Only sessions routed through the proxy
are captured as raw traces, and those are aap's copy.

### Claude Code deletes old transcripts

Claude Code removes `~/.claude/projects/*/*.jsonl` older than
`cleanupPeriodDays` **on startup, silently**. The default is **30 days**, and
the key is often not set at all. If your Claude history looks shorter than it
should, that is the cause — not aap.

To keep it:

```json
// ~/.claude/settings.json
{ "cleanupPeriodDays": 3650 }
```

…then back up `~/.claude/projects` once, and either run `aap import` regularly
or route the agent through the proxy (`aap route --write`), which keeps the raw
trace in aap's own store.

Tracked in [#57](https://github.com/rguiu/ai-agent-profiler/issues/57): aap
should warn before this happens instead of documenting it after the fact.

## Cost and pricing

Cost precedence is fixed:

1. a dollar cost returned by the provider (`usage.cost`, `total_cost`, …)
2. an explicit `[pricing."<model>"]` entry in your config
3. the bundled catalogue (`[cost] builtin = true`, on by default)

```toml
[cost]
builtin = true

[pricing."deepseek-chat"]
inputPerMTok = 0.27
outputPerMTok = 1.10
```

```bash
aap pricing list                  # bundled rates
aap pricing check                 # models with unpriced requests
aap pricing suggest <model>       # what a model resolves to
```

If usage is genuinely absent, tokens/cost stay `null` — never silently `$0`.

Bundled rates are deliberately conservative: they use list/peak rates, so an
estimate may be slightly high rather than understate spend. Add a `[pricing]`
entry for exact billing.

## Comparing models and harnesses

Tags make experiments comparable:

```bash
aap run --meta harness=opencode --meta model=deepseek-flash \
        --meta task=fix-bug --meta run=flash-1 opencode
aap tag <session-id> verify=pass
```

```bash
aap compare --by model
aap compare --by harness --since 30
aap compare --by kind
aap compare --by model --project ~/Projects/my-repo --since 30
aap compare --by meta.task --json
```

`GET /compare?by=model&since=30` and MCP `compare_groups` expose the same data. Compare
`cost/request`, `tokens/request` and success (`verify`) — not raw totals — when sessions
differ in length.

## MCP server

`aap mcp` starts a stdio MCP server. Tools include `list_sessions`, `get_session`,
`get_request`, `session_health`, `get_advice`, `compare`, `compare_groups`,
`command_breakdown`, `stats`, `top_tools`, `idle_gaps`, `projects`,
`session_timeline`, `session_lengths`, `raw_sql`, and the search tools
(`search_history`, `search_edits`, `search_errors`, `find_previous_fix`,
`recall_session`).

Add it to `opencode.json`:

```json
{
  "mcp": {
    "aap": { "type": "local", "command": ["aap", "mcp"], "enabled": true }
  }
}
```

Claude Code can use the same stdio command via its MCP configuration.

## Dashboard and API

```
GET /ui                         # dashboard (also at /)
GET /stats                      # totals
GET /sessions                   # sessions with rolled-up metrics
GET /sessions/:id               # session detail + analysis + health
GET /sessions/:id/health        # deterministic health issues
GET /health/sessions?limit=6    # recent health summary
GET /advice?since=7&limit=10    # cross-session priorities
GET /requests/:id?events=1      # request detail + raw trace events
GET /requests/:id/messages      # per-message context breakdown
GET /tools /commands /models    # usage breakdowns
GET /compare?by=model&since=30  # aggregate comparison
GET /search?q=...               # full-text search
GET /search/status              # index health
GET /health                     # proxy liveness
```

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

## Provider setup

### opencode + DeepSeek

```toml
[providers.deepseek]
upstream = "https://api.deepseek.com"
```

```bash
aap serve
aap run opencode
```

`aap run opencode` injects an `OPENCODE_CONFIG_CONTENT` that routes each configured
provider through the proxy. opencode supplies its own API key; the proxy forwards it and
redacts it from stored traces.

### Ollama

Point the Ollama provider at the **local daemon**, not `ollama.com`:

```toml
[providers.ollama]
upstream = "http://127.0.0.1:11434"
```

The daemon handles model routing and cloud authentication. See the Ollama details in
[`ARCHITECTURE.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/ARCHITECTURE.md) and the routing notes below.

### Claude Code + Ollama cloud

```bash
aap run ollama claude
```

This is the launcher that ollama's own `launch` cannot route. Sessions are tagged
`provider=ollama-cloud`; add `[pricing.*]` or rely on the bundled catalogue for cost.

## Shell hooks

Optional wrappers in `~/.aap/bin/` trim tool output before it enters context. They never
touch the API request body.

```bash
aap hook install
aap hook status
aap run --hooks opencode
```

## Cache maintenance

The only proxy-level cache levers are ones that preserve the cached prefix:

- `aap route --write --cache-1h claude` — Claude Code's native 1h cache TTL.
- `aap run claude --cache-1h` — proxy rewrite for clients/versions without the setting.
- `AAP_KEEP_ALIVE=1 aap run claude` — replay the last request with `max_tokens: 1`.

Request-body rewriting was measured and mostly loses to the provider's prompt cache. See
[`docs/optimization/FINDINGS.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/docs/optimization/FINDINGS.md).

## Benchmarks

`benchmarks/` contains reproducible task fixtures. The runner resets the workspace,
invokes the agent, verifies the result, and tags the session with `verify=pass|fail`.
`aap check --baseline <tag> --current <tag>` gates regressions in cost, tool calls or
context growth. See [`benchmarks/README.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/benchmarks/README.md) and
[`docs/validation-architecture.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/docs/validation-architecture.md).

### Agent registry

Add agents to `benchmarks/agents.toml` — no code changes needed:

```toml
[my-agent]
binary = "my-agent"
invoke = "-p --auto"
env = { API_KEY = "<your-api-key>" }
```

## Development

```bash
npm install
npm run dev -- --help
npm test
npm run lint
npm run typecheck
npm run build
```

## Documentation

- [`ARCHITECTURE.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/ARCHITECTURE.md) — design, routing, storage, security.
- [`ROADMAP.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/ROADMAP.md) — what is next.
- [`docs/REQUEST-KINDS.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/docs/REQUEST-KINDS.md) — request classification.
- [`VISION.md`](https://github.com/rguiu/ai-agent-profiler/blob/main/VISION.md) — why this exists.

## License

MIT. See [`LICENSE`](https://github.com/rguiu/ai-agent-profiler/blob/main/LICENSE).
