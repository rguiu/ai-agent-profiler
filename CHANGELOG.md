# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the major version is
`0`, minor releases may contain breaking changes.

## [Unreleased]

### Changed

- `aap mcp` now advertises two tools instead of 23: `describe` (schema, views, and
  worked queries) and `query` (one read-only SELECT, capped at 200 rows / 8000
  chars, with a `--- TRUNCATED ---` marker when a cap is hit). The old 23 tools
  remain available with `surface = "classic"` in `[mcp]` or
  `AAP_MCP_SURFACE=classic`.

### Added

- Read-only views `v_session_summary`, `v_request_detail`, `v_tool_breakdown`,
  `v_model_usage` and `v_idle_gaps`, created when the store opens, so the
  questions the classic macros answered are one SELECT each.

## [0.2.0] - 2026-12-06

0.2.0 release. Runtime behaviour is unchanged from `0.1.0` apart from the demo
client label and patched dependencies; this release adds release automation.

### Added

- A tag-triggered release gate that packs and install-smokes the exact tarball
  before publishing.
- Pre-release versions publish under the `next` dist-tag and create a GitHub
  pre-release instead of moving `latest`.

### Fixed

- Updated `@modelcontextprotocol/sdk`, `smol-toml` and `zod`, and refreshed
  transitive dependencies. `npm audit --omit=dev` now reports zero
  vulnerabilities.
- `aap demo` now uses the canonical `claude` client label instead of
  `claude-code`, so its synthetic session no longer trips the malformed-client
  health rule.

### Removed

- The obsolete AISH planning section and `docs/aish-requirements.md`. The profiler
  remains runtime-agnostic and evidence-driven.

## [0.1.0] - 2026-12-06

### Added

- Transparent local proxy for Anthropic, OpenAI, DeepSeek, Bedrock and Ollama.
- Raw NDJSON traces with secret redaction and gzip/br/deflate/zstd support.
- Token, cost and cache accounting with a bundled pricing catalogue.
- Session health, cross-session advice, comparisons and Markdown/JSON export.
- Web dashboard at `/ui` with light and dark themes, read API, full-text search
  and an MCP server.
- `aap route` for Claude Code, opencode, pi and Ollama, with dry-run, backups,
  safe undo, JSONC and XDG support, and `--force` for explicit overrides.
- Shell-hook wrappers that trim noisy tool output before it enters context.
- Benchmark fixtures, verification runs and regression gates.

### Changed

- Node 22+ is now the supported runtime.

### Fixed

- `aap route --undo` removes only the keys `aap` wrote instead of restoring the
  whole backup, so later edits to the same config are preserved.
- JSON configs with comments (JSONC) are read correctly.
- Config discovery respects `$XDG_CONFIG_HOME` for opencode.
- The missing-config error now points at `aap install` instead of `./install.sh`.
