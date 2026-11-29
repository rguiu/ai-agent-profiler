# Feedback and next steps

> This file is the reply. The chat pane is not reliably scrollable, so read it here.
>
> Status 2026-11-29: removals implemented (introspection, session-vs-session UI);
> `aap health`, `aap usage`, `aap doctor`, MCP `session_health`, and the UI modern
> pass are in place. Remaining: `aap demo`, `aap advise`, `aap top`, `aap report`.

## First: I got the format wrong

You said the terminal/OpenCode session does not scroll, so my long chat replies were unreadable. I kept replying in chat anyway. That was my mistake.

I cannot fix the terminal/chat scroll from this repository. The only useful thing I can do is keep chat replies short and put longer answers in files like this one.

## Introspection

**Recommendation: remove it.**

It is not uniquely useful. Everything `aap intro` does can be done by attaching `aap mcp` to any agent and asking questions against the database.

What `aap intro` adds is only:

- a canned prompt,
- a separate `introspections/` run directory and `CLAUDE.md`,
- a `write_report` MCP tool,
- a registry of `report.json` files,
- an “Introspections” tab in the dashboard.

That is a lot of surface for something an MCP client already does more flexibly. It is also the most fragile part of the product: an LLM produces arbitrary JSON, the UI trusts it, the prompt needs versioning, and the file path needed a security fix.

What to remove:

- the `aap intro` command,
- the introspections directory and dashboard tab,
- the `write_report` tool and report schema,
- the `CLAUDE.md` seeding done by `aap install`.

What to keep:

- `aap mcp`,
- MCP tools for sessions, search, advice, and health,
- deterministic `aap advise` / `aap report` for the “one command to analyse” case.

If you want the “agent profiles agent” demo, it belongs in a blog post, not in the product.

## Session comparison

**Recommendation: remove the session-vs-session UI; keep aggregate analysis in the CLI/API if it is useful to you.**

Two different things got mixed together:

- **Aggregate** (`--by model`, `--by kind`, `--by harness`) asks “which model/kind/project is expensive or slow across my history?” That is analytical and can stay in the CLI/API.
- **Session-vs-session** asks “why did this run differ from that run?” It is only meaningful when both runs did the same task. That is a benchmark laboratory tool, not a daily view.

So remove:

- the “Compare with…” picker on the session page,
- the `#/compare/sessions` page,
- the `GET /compare/sessions` endpoint.

Keep, optionally:

- `aap compare --by model|kind|harness` for analysis,
- `aap compare <id> <id>` only if you actually run controlled experiments.

## What is actually missing

You want **issues detection in a running or finished session**, not another comparison table. The useful version is:

- cache hit drops and cache regenerations, with the request and excess tokens,
- prefix instability / mid-history mutation,
- context growth and compaction events,
- malformed harness signals: missing usage/model, parse failures, unknown encoding, empty responses, HTTP errors, odd tool-call shapes, malformed client labels,
- tool error loops and retries,
- repeated reads and result-token amplification,
- budget thresholds,
- “what changed since the last run of this task”.

That works on one session without needing a baseline, and it can run live in `aap serve` / `aap top`. This is the area I would build next.

## The 8080 UI

You are right: I did not redesign it. I only added pages using the existing styles. It is still the same dense, dated dashboard.

A real pass should be:

1. Remove dead/experimental surfaces first (introspections, session comparison page).
2. Define a small design system: spacing, type scale, cards, tables, badges, tabs, toolbar, empty states.
3. Restructure the session page: health/issues at the top, conversation in the middle, raw metrics behind tabs.
4. Make the dashboard about decisions: spend, cache health, top issues, recent regressions.
5. Fix the real scroll containers and test narrow widths.

This should be one coherent redesign, not more incremental patches.

## Proposed order

1. Remove introspection and the session-comparison UI.
2. Build session health / issue detection.
3. Redesign the dashboard around that.
4. Keep `aap mcp`, `aap advise`, and aggregate analysis in the CLI/API.

If you confirm the removals, that is the next change. I will keep chat replies to one or two lines and put detail in files.
