# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the major version is
`0`, minor releases may contain breaking changes.

## [Unreleased]

### Added

- `aap route --force` to allow overwriting a base URL that points at a different
  gateway, and `--json` / `--dry-run` output for scripting.

### Changed

- Node 22+ is now the supported runtime.

### Fixed

- `aap route --undo` removes only the keys `aap` wrote instead of restoring the whole
  backup, so later edits to the same config are preserved.
- JSON configs with comments (JSONC) are read correctly.
- Config discovery respects `$XDG_CONFIG_HOME` for opencode.
- The missing-config error now points at `aap install` instead of `./install.sh`.

### Removed

- The obsolete AISH planning section and `docs/aish-requirements.md`. The profiler
  remains runtime-agnostic and evidence-driven.

## [0.1.0] - 2026-12-06

### Added

- Transparent local proxy for Anthropic, OpenAI, DeepSeek, Bedrock and Ollama.
- Raw NDJSON traces with secret redaction and gzip/br/deflate/zstd support.
- Token, cost and cache accounting with a bundled pricing catalogue.
- Session health, cross-session advice, comparisons and Markdown/JSON export.
- Web dashboard at `/ui`, read API, full-text search and an MCP server.
- `aap route` for Claude Code, opencode, pi and Ollama, with dry-run, backups and undo.
- Shell-hook wrappers that trim noisy tool output before it enters context.
- Benchmark fixtures, verification runs and regression gates.
