import { basename } from "node:path";

/**
 * `ollama launch <agent>` does not read the provider entries `aap route` writes
 * into opencode's or pi's config: at launch time it hands the agent an inline
 * config whose base URL is `OLLAMA_HOST + "/v1"` (see ollama's
 * `cmd/launch/opencode.go`, `buildInlineConfig`). The inline config wins over
 * the user-level file, so routing those launches means setting `OLLAMA_HOST`
 * for the `ollama` process itself.
 *
 * `aap route` therefore owns a marked block in the user's login profile. It
 * defines a function rather than a bare `export` on purpose: `ollama serve`
 * reads `OLLAMA_HOST` to choose its bind address, so a global export would make
 * the daemon fight the proxy for the same port. Only `launch` is redirected.
 */

export const OLLAMA_BLOCK_BEGIN = "# >>> aap route: ollama >>>";
export const OLLAMA_BLOCK_END = "# <<< aap route: ollama <<<";

/** `export OLLAMA_HOST=…` (POSIX) or `set -gx OLLAMA_HOST …` (fish). */
const EXPORTED_OLLAMA_HOST_RES = [
  /^\s*export\s+OLLAMA_HOST=(?:"([^"]+)"|'([^']+)'|([^\s#]+))/,
  /^\s*set\s+(?:-gx|--global|--export|-x)\s+OLLAMA_HOST\s+(?:"([^"]+)"|'([^']+)'|([^\s#]+))/,
];

/** Origin the managed block assigns, when there is one. */
const MANAGED_ORIGIN_RE = /OLLAMA_HOST=(?:"([^"]+)"|'([^']+)')/;

/** Base URL the block exports for clients that build their own HTTP request. */
const MANAGED_BASE_URL_RE =
  /OLLAMA_BASE_URL\s*(?:=\s*)?(?:"([^"]+)"|'([^']+)')/;

export type ShellKind = "posix" | "fish";

/** Syntax family for `$SHELL`, or null for a shell we don't write. */
export function shellKind(
  env: NodeJS.ProcessEnv = process.env,
): ShellKind | null {
  switch (basename(env.SHELL ?? "")) {
    case "zsh":
    case "bash":
      return "posix";
    case "fish":
      return "fish";
    default:
      return null;
  }
}

/** OpenAI-compatible base URL for a proxy origin (`OLLAMA_HOST` carries no path). */
export function ollamaBaseUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/v1`;
}

/** Login profile for `$SHELL`, or null for a shell we can't edit safely. */
export function shellProfilePath(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  switch (basename(env.SHELL ?? "")) {
    case "zsh":
      return `${home}/.zshrc`;
    case "bash":
      return `${home}/.bashrc`;
    case "fish":
      return `${home}/.config/fish/config.fish`;
    default:
      return null;
  }
}

/** The block `aap route` writes: route `ollama launch`, nothing else. */
export function ollamaShellBlock(
  origin: string,
  kind: ShellKind = "posix",
): string {
  const header = [
    OLLAMA_BLOCK_BEGIN,
    "# `ollama launch <agent>` builds the agent's base URL from OLLAMA_HOST when",
    "# it starts, so the provider entries `aap route` writes for opencode and pi",
    "# never apply. Scoped to `launch`: `ollama serve` reads OLLAMA_HOST for its",
    "# bind address and has to keep its own.",
    "# Clients that build the HTTP request themselves only read OLLAMA_BASE_URL,",
    "# so the proxy's `/v1` is exported too.",
  ];
  if (kind === "fish") {
    return [
      ...header,
      `set -gx OLLAMA_BASE_URL '${ollamaBaseUrl(origin)}'`,
      "function ollama",
      '  if test "$argv[1]" = "launch"',
      `    OLLAMA_HOST='${origin}' command ollama $argv`,
      "  else",
      "    command ollama $argv",
      "  end",
      "end",
      OLLAMA_BLOCK_END,
    ].join("\n");
  }
  return [
    ...header,
    `export OLLAMA_BASE_URL='${ollamaBaseUrl(origin)}'`,
    "ollama() {",
    '  if [ "$1" = "launch" ]; then',
    `    OLLAMA_HOST='${origin}' command ollama "$@"`,
    "  else",
    '    command ollama "$@"',
    "  fi",
    "}",
    OLLAMA_BLOCK_END,
  ].join("\n");
}

export interface OllamaShellState {
  /** The managed block is present. */
  managed: boolean;
  /** Origin the managed block assigns (null when absent or unparseable). */
  managedOrigin: string | null;
  /** `OLLAMA_BASE_URL` the managed block exports (null when absent — an
   *  older block, written before that export existed). */
  managedBaseUrl: string | null;
  /** Origin of the user's own `export OLLAMA_HOST=…`, if the profile has one. */
  exportedOrigin: string | null;
}

/** What a profile currently says about `OLLAMA_HOST`. */
export function ollamaShellState(text: string): OllamaShellState {
  const managed = managedRange(text);
  const outsideManaged =
    managed === null
      ? text
      : text.slice(0, managed.start) + text.slice(managed.end);

  let exportedOrigin: string | null = null;
  for (const line of outsideManaged.split("\n")) {
    for (const regex of EXPORTED_OLLAMA_HOST_RES) {
      const match = regex.exec(line);
      if (!match) continue;
      exportedOrigin = match[1] ?? match[2] ?? match[3] ?? null;
      break;
    }
  }

  return {
    managed: managed !== null,
    managedOrigin: managed === null ? null : managedOriginIn(managed.body),
    managedBaseUrl: managed === null ? null : managedBaseUrlIn(managed.body),
    exportedOrigin,
  };
}

/** Add the managed block, or update an existing one to `origin`. */
export function upsertOllamaBlock(
  text: string,
  origin: string,
  kind: ShellKind = "posix",
): string {
  const block = ollamaShellBlock(origin, kind);
  const managed = managedRange(text);
  if (managed !== null) {
    return text.slice(0, managed.start) + block + text.slice(managed.end);
  }
  // Keep the user's last line intact whether or not the file ended with a
  // newline, and leave one blank line before our block.
  const base = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`;
  return `${base}${base.length > 0 ? "\n" : ""}${block}\n`;
}

/** Remove the managed block, leaving the user's own lines untouched. */
export function removeOllamaBlock(text: string): string {
  const managed = managedRange(text);
  if (managed === null) return text;

  const before = text.slice(0, managed.start);
  const after = text.slice(managed.end);
  // `upsertOllamaBlock` separated the block from the user's content with one
  // blank line and terminated the block with a newline; drop both again so an
  // undo is byte-identical apart from the block itself.
  return `${before.replace(/\n\n$/, "\n")}${after.replace(/^\n/, "")}`;
}

interface ManagedRange {
  start: number;
  end: number;
  body: string;
}

function managedRange(text: string): ManagedRange | null {
  const lines = text.split("\n");
  const beginLine = lines.findIndex(
    (line) => line.trim() === OLLAMA_BLOCK_BEGIN,
  );
  if (beginLine === -1) return null;
  const endLine = lines.findIndex(
    (line, index) => index > beginLine && line.trim() === OLLAMA_BLOCK_END,
  );
  if (endLine === -1) return null;

  // Character offsets, so callers can splice the block without splitting the
  // file again and losing the user's line endings.
  const lineStart = (line: number): number => {
    let offset = 0;
    for (let index = 0; index < line; index += 1) {
      offset += (lines[index]?.length ?? 0) + 1;
    }
    return offset;
  };
  const start = lineStart(beginLine);
  const end = lineStart(endLine) + (lines[endLine]?.length ?? 0);
  return { start, end, body: text.slice(start, end) };
}

function managedOriginIn(body: string): string | null {
  const match = MANAGED_ORIGIN_RE.exec(body);
  return match?.[1] ?? match?.[2] ?? null;
}

function managedBaseUrlIn(body: string): string | null {
  const match = MANAGED_BASE_URL_RE.exec(body);
  return match?.[1] ?? match?.[2] ?? null;
}
