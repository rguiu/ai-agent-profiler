import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, withBuiltinProviders } from "../config/index.js";
import {
  CLIENT_IDS,
  alternateConfigPaths,
  clientConfigPath,
  clientPatch,
  configHasPatch,
  findRoutingConflicts,
  isRouted,
  mergeConfig,
  originOfUrl,
  revertPatch,
  type ClientId,
  type RoutingConflict,
} from "../routing/route-config.js";
import { parseJsonc } from "../routing/jsonc.js";
import { proxyOrigin } from "../routing/origin.js";
import {
  findRoutingHazards,
  formatRoutingHazards,
  opencodeServiceProbe,
} from "../routing/opencode-service.js";
import {
  ollamaBaseUrl,
  ollamaShellState,
  removeOllamaBlock,
  shellKind,
  shellProfilePath,
  upsertOllamaBlock,
} from "../routing/shell-profile.js";

const BACKUP_SUFFIX = ".aap-backup";
const MARKER_VERSION = 1;

interface MarkerFile {
  path: string;
  existed: boolean;
  kind?: "json" | "shell";
  /** The exact keys `aap` wrote, so `--undo` can remove only those. */
  patch?: Record<string, unknown>;
}

interface Marker {
  version: number;
  origin: string;
  files: MarkerFile[];
}

interface Options {
  write: boolean;
  undo: boolean;
  force: boolean;
  json: boolean;
  cacheTtl?: "1h";
  clients: ClientId[];
}

interface ClientReport {
  client: ClientId;
  path: string | null;
  state: string;
  /** The patch (or a human summary for the shell route). */
  patch: unknown;
  conflicts: RoutingConflict[];
  notes: string[];
  written: boolean;
  skipped?: string;
}

/**
 * `aap route` — point agents at the proxy without a launcher.
 *
 * Reads the client config files agents already load and reports whether they are
 * routed; `--write` applies the edits (with a backup + a marker so `--undo` is
 * exact). This is the wrapper-free path: the base URL is constant, and sessions
 * are attributed from the request (Claude Code sends `x-claude-code-session-id`).
 */
export async function route(args: string[]): Promise<void> {
  const opts = parseArgs(args);
  if (opts.undo) {
    undo(homedir());
    return;
  }

  // Built-ins included on purpose: opencode resolves a model id to a provider
  // that has to exist in its own config, and `ollama-cloud/<model>` is in
  // opencode's catalog. Without the entry opencode sends that model straight to
  // ollama.com, so the run is real but untraced. Only the opencode patch is
  // built from the provider map (claude and pi name their providers
  // explicitly), so no other client grows a built-in.
  const config = withBuiltinProviders(loadConfig());
  const origin = proxyOrigin(config.server);
  const healthy = await probe(origin);
  const home = homedir();
  const reports: ClientReport[] = [];

  if (!opts.json) printHealth(origin, healthy);

  const targets = opts.clients.length > 0 ? opts.clients : [...CLIENT_IDS];
  const hazards = targets.includes("opencode")
    ? collectOpenCodeHazards(origin, Object.keys(config.providers))
    : [];
  if (!opts.json) {
    const lines = formatRoutingHazards(hazards);
    if (lines.length > 0) console.log("");
    for (const line of lines) console.log(line);
  }

  const allowedOrigins = allowedOriginsFor(origin, config.providers, home);
  const applied: { client: ClientId; path: string }[] = [];

  for (const client of targets) {
    if (client === "ollama") {
      const report = routeOllama(origin, opts.write, opts.json);
      reports.push(report);
      if (report.written && report.path !== null) {
        applied.push({ client, path: report.path });
      }
      continue;
    }
    const patch = clientPatch(client, origin, config.providers, {
      env: process.env,
      cacheTtl: opts.cacheTtl,
    });
    if (Object.keys(patch).length === 0) {
      reports.push({
        client,
        path: null,
        state: "skipped",
        patch,
        conflicts: [],
        notes: ["no matching provider in config"],
        written: false,
        skipped: "no-provider",
      });
      if (!opts.json) {
        console.log(
          `\n${label(client)}: no matching provider in config — skipped`,
        );
      }
      continue;
    }
    const path = clientConfigPath(client, home, process.env);
    const existing = readJson(path);
    if (existing === "broken") {
      const note = `${displayPath(path)} is not valid JSON — fix it first, nothing written`;
      reports.push({
        client,
        path,
        state: "invalid",
        patch,
        conflicts: [],
        notes: [note],
        written: false,
        skipped: "invalid-json",
      });
      if (!opts.json) console.log(`\n${label(client)}: ${note}`);
      continue;
    }
    // A provider added to config after the first `aap route` is missing from the
    // agent's file even though another provider already points at the proxy.
    // Compare the whole patch so the new entry gets written instead of skipped.
    const routed = existing !== null && configHasPatch(existing, patch);
    const conflicts =
      existing === null
        ? []
        : findRoutingConflicts(existing, patch, allowedOrigins);
    const notes = [
      ...alternateNotes(client, path, home),
      ...projectConfigNotes(client),
    ];
    const report: ClientReport = {
      client,
      path,
      state: stateLabel(client, existing, routed, origin),
      patch,
      conflicts,
      notes,
      written: false,
    };
    reports.push(report);

    if (!opts.json) {
      console.log(`\n${label(client)}  ${displayPath(path)}`);
      console.log(`  state:  ${report.state}`);
      console.log(`  patch:  ${summarizePatch(client, patch)}`);
      for (const conflict of conflicts) {
        console.log(`  conflict: ${formatConflict(conflict)}`);
      }
      for (const note of notes) console.log(`  note:   ${note}`);
    }

    if (!opts.write) continue;
    if (routed && conflicts.length === 0) {
      if (!opts.json) console.log(`  ...already routed, left untouched`);
      continue;
    }
    if (conflicts.length > 0 && !opts.force) {
      report.skipped = "conflict";
      if (!opts.json) {
        console.log(
          `  ...refusing to overwrite an existing base URL; re-run with --force`,
        );
      }
      continue;
    }
    applyPatch(path, existing, patch, origin);
    report.written = true;
    applied.push({ client, path });
    if (!opts.json) {
      const backup = existsSync(path + BACKUP_SUFFIX);
      const suffix = backup
        ? ` (original kept as ${BACKUP_SUFFIX})`
        : existing === null
          ? " (created)"
          : "";
      console.log(`  wrote:  ${displayPath(path)}${suffix}`);
    }
  }

  if (opts.json) {
    console.log(
      JSON.stringify({ origin, healthy, hazards, clients: reports }, null, 2),
    );
    return;
  }

  if (opts.write) {
    const skippedConflicts = reports.filter(
      (report) => report.skipped === "conflict",
    ).length;
    if (applied.length === 0) {
      if (skippedConflicts > 0) {
        console.log(
          `\nNothing written — ${skippedConflicts} client(s) have an existing base URL; re-run with --force to overwrite.`,
        );
      } else {
        console.log(
          `\nNothing to do — all selected clients are already routed.`,
        );
      }
    } else {
      console.log(
        `\nRouted ${applied.length} client(s). Start the proxy with \`aap serve\`.`,
      );
      console.log(
        `Claude Code sends its own session id, so sessions are attributed per`,
      );
      console.log(
        `conversation. opencode/pi have no session id: their traffic is grouped`,
      );
      console.log(
        `as unattributed-<client>-… and split after [sessions].idleTimeoutMs.`,
      );
      console.log(`Undo with \`aap route --undo\`.`);
      if (applied.some((entry) => entry.client === "ollama")) {
        console.log(
          `Open a new terminal (or \`exec $SHELL\`) so the \`ollama\` shell function`,
        );
        console.log(`is loaded before the next \`ollama launch\`.`);
      }
      if (skippedConflicts > 0) {
        console.log(
          `\nSkipped ${skippedConflicts} client(s) with an existing base URL; re-run with --force to overwrite.`,
        );
      }
    }
  } else if (targets.some((c) => c !== "ollama")) {
    console.log(
      `\nRe-run with \`aap route --write\` to apply, or \`aap route --write claude\` for one client.`,
    );
    console.log(
      `Claude Code optimisations (ENABLE_TOOL_SEARCH, CLAUDE_CODE_AUTO_MODE_SERVER)`,
    );
    console.log(
      `are written into the same settings file; add --cache-1h for the 1h prompt cache.`,
    );
  }
}

function parseArgs(args: string[]): Options {
  let write = false;
  let undo = false;
  let force = false;
  let json = false;
  let cacheTtl: "1h" | undefined;
  const clients: ClientId[] = [];
  for (const arg of args) {
    if (arg === "--write") write = true;
    else if (arg === "--dry-run") write = false;
    else if (arg === "--undo") undo = true;
    else if (arg === "--force") force = true;
    else if (arg === "--json") json = true;
    else if (arg === "--cache-1h") cacheTtl = "1h";
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: aap route [--write|--dry-run] [--undo] [--force] [--json] [--cache-1h] [claude|opencode|pi|ollama ...]",
      );
      process.exit(0);
    } else if ((CLIENT_IDS as readonly string[]).includes(arg)) {
      clients.push(arg as ClientId);
    } else {
      console.error(`aap route: unknown argument "${arg}"`);
      process.exitCode = 1;
    }
  }
  return { write, undo, force, json, cacheTtl, clients };
}

async function probe(origin: string): Promise<boolean> {
  try {
    const res = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function printHealth(origin: string, healthy: boolean): void {
  console.log(`aap route — point agents at the profiler without a launcher\n`);
  console.log(
    `proxy:  ${origin}  ${healthy ? "ok" : "UNREACHABLE (start it with `aap serve`)"}`,
  );
}

/**
 * opencode 2.x prefers the shared background service's env over the config
 * file. A launcher-started daemon (or an inherited OPENCODE_CONFIG_CONTENT)
 * therefore wins over the file `aap route` writes, silently attributing raw
 * sessions to a session from a past `aap run`. Surface it instead of letting it
 * look routed.
 */
function collectOpenCodeHazards(
  origin: string,
  providers: readonly string[],
): ReturnType<typeof findRoutingHazards> {
  return findRoutingHazards({
    origin,
    providers,
    env: process.env,
    probe: opencodeServiceProbe,
  });
}

/**
 * Route `ollama launch <agent>` and the direct HTTP clients. Unlike Claude
 * Code, opencode and pi, ollama takes no config file of its own for this: it
 * builds the agent's inline config from `OLLAMA_HOST` at launch time, which
 * overrides the provider entries `aap route` writes for opencode/pi. The only
 * lever is the environment, so the managed block lives in the login profile and
 * scopes the redirect to `launch`. `OLLAMA_BASE_URL` is exported alongside it
 * because clients that build the request themselves read that variable and
 * never run `ollama launch`.
 *
 * Returns a report for the machine-readable `--json` output.
 */
function routeOllama(
  origin: string,
  write: boolean,
  silent = false,
): ClientReport {
  const home = homedir();
  const path = shellProfilePath(home, process.env);
  const baseUrl = ollamaBaseUrl(origin);
  const log = silent ? () => undefined : console.log;
  log(
    `\n${label("ollama")}  ${path === null ? `(unsupported $SHELL "${process.env.SHELL ?? ""}")` : displayPath(path)}`,
  );

  const block = [
    `export OLLAMA_BASE_URL='${baseUrl}'  # HTTP clients`,
    `ollama() { … OLLAMA_HOST='${origin}' command ollama "$@" … }  # \`launch\` only`,
  ].join("  +  ");
  if (path === null) {
    log(`  state:  not routed`);
    log(`  patch:  ${block}`);
    log(
      `\n  aap route only edits zsh, bash and fish profiles; add this function yourself.`,
    );
    return {
      client: "ollama",
      path: null,
      state: "not routed",
      patch: block,
      conflicts: [],
      notes: [
        "aap route only edits zsh, bash and fish profiles; add this yourself",
      ],
      written: false,
      skipped: "unsupported-shell",
    };
  }

  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const state = ollamaShellState(text);
  const routed = state.managed
    ? state.managedOrigin === origin && state.managedBaseUrl === baseUrl
    : state.exportedOrigin === origin;
  const report: ClientReport = {
    client: "ollama",
    path,
    state: ollamaStateLabel(state, origin, routed),
    patch: block,
    conflicts: [],
    notes: [],
    written: false,
  };
  log(`  state:  ${report.state}`);
  log(`  patch:  ${report.patch}`);

  if (!write) return report;
  if (routed) {
    const note = state.managed
      ? "already routed, left untouched"
      : "your export already routes it; left untouched (it also moves `ollama serve`'s bind address)";
    report.notes.push(note);
    log(`  ...${note}`);
    return report;
  }

  const backup = path + BACKUP_SUFFIX;
  const existed = existsSync(path);
  // Keep the first backup pristine so it is still the file the user had before
  // `aap route` touched anything. A profile `aap` created has no original.
  if (existed && !wasCreatedByAap(path) && !existsSync(backup)) {
    writeFileSync(backup, text);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, upsertOllamaBlock(text, origin, shellKind() ?? "posix"));
  recordMarker(path, existed, origin, "shell");
  report.written = true;
  log(
    existed
      ? `  wrote:  ${displayPath(path)} (original kept as ${BACKUP_SUFFIX})`
      : `  wrote:  ${displayPath(path)} (created)`,
  );
  return report;
}

function ollamaStateLabel(
  state: ReturnType<typeof ollamaShellState>,
  origin: string,
  routed: boolean,
): string {
  if (routed) {
    return state.managed
      ? "routed"
      : `routed (OLLAMA_HOST exported in this file)`;
  }
  if (state.managed) {
    if (state.managedOrigin !== origin) {
      return `routed to ${state.managedOrigin ?? "an unreadable value"} — not ${origin} (will be updated)`;
    }
    return `missing OLLAMA_BASE_URL=${ollamaBaseUrl(origin)} (will be updated)`;
  }
  if (state.exportedOrigin) {
    return `not routed — OLLAMA_HOST is exported to ${state.exportedOrigin}`;
  }
  return `not routed (proxy is ${origin})`;
}

function applyPatch(
  path: string,
  existing: Record<string, unknown> | null,
  patch: Record<string, unknown>,
  origin: string,
): void {
  const merged = mergeConfig(existing ?? {}, patch);
  mkdirSync(dirname(path), { recursive: true });
  const backup = path + BACKUP_SUFFIX;
  // Keep the first backup as the pristine original: re-writing an already
  // routed file must not overwrite it with the routed copy. A file `aap`
  // created has no user original, so it gets no backup at all.
  if (existing !== null && !wasCreatedByAap(path) && !existsSync(backup)) {
    writeFileSync(backup, JSON.stringify(existing, null, 2) + "\n");
  }
  writeFileSync(path, JSON.stringify(merged, null, 2) + "\n");
  recordMarker(path, existing !== null, origin, "json", patch);
}

function wasCreatedByAap(path: string): boolean {
  const marker = readMarker(markerPathFor(homedir()));
  return (
    marker?.files.some(
      (file) => file.path === path && file.existed === false,
    ) ?? false
  );
}

function recordMarker(
  path: string,
  existed: boolean,
  origin: string,
  kind: "json" | "shell",
  patch?: Record<string, unknown>,
): void {
  const markerPath = markerPathFor(homedir());
  const marker = readMarker(markerPath);
  const files = marker?.files ?? [];
  const index = files.findIndex((file) => file.path === path);
  if (index === -1) {
    files.push({ path, existed, kind, ...(patch ? { patch } : {}) });
  } else {
    const previous = files[index]!;
    files[index] = {
      ...previous,
      kind,
      // Accumulate every patch `aap` has written, so undo removes providers
      // added by a later run too. `existed` stays as it was on the first run.
      ...(patch ? { patch: mergeConfig(previous.patch ?? {}, patch) } : {}),
    };
  }
  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(
    markerPath,
    JSON.stringify({ version: MARKER_VERSION, origin, files }, null, 2) + "\n",
  );
}

function undo(home: string): void {
  const markerPath = markerPathFor(home);
  const marker = readMarker(markerPath);
  if (!marker || marker.files.length === 0) {
    console.log("aap route: nothing to undo (no routing applied by aap).");
    return;
  }
  for (const file of marker.files) {
    if (file.kind === "shell") {
      undoShellProfile(file.path, file.existed);
      continue;
    }
    if (file.patch) {
      undoJsonPatch(file);
      continue;
    }
    // Legacy marker (written before the patch was recorded): fall back to the
    // backup. New markers never take this path.
    const backup = file.path + BACKUP_SUFFIX;
    if (file.existed && existsSync(backup)) {
      renameSync(backup, file.path);
      console.log(`restored ${displayPath(file.path)}`);
    } else {
      // No original file: remove what we created.
      rmSync(file.path, { force: true });
      console.log(`removed  ${displayPath(file.path)}`);
    }
    rmSync(backup, { force: true });
  }
  rmSync(markerPath, { force: true });
  console.log("aap route: routing removed.");
}

/**
 * Remove only the keys `aap` wrote, keeping edits made after routing (MCP
 * servers, models, permissions, …). The backup is deleted once the edit is
 * undone; it was a safety net for this exact operation.
 */
function undoJsonPatch(file: MarkerFile): void {
  const backup = file.path + BACKUP_SUFFIX;
  if (!existsSync(file.path)) {
    rmSync(backup, { force: true });
    return;
  }
  const current = readJson(file.path);
  if (current === "broken" || current === null) {
    console.log(
      `skipped  ${displayPath(file.path)} (not valid JSON — left untouched)`,
    );
    return;
  }
  const backupValue = existsSync(backup) ? readJson(backup) : null;
  const original =
    backupValue === "broken" || backupValue === null ? {} : backupValue;
  const remaining = revertPatch(current, file.patch, original) as Record<
    string,
    unknown
  >;
  if (Object.keys(remaining).length === 0) {
    rmSync(file.path, { force: true });
    console.log(`removed  ${displayPath(file.path)}`);
  } else {
    writeFileSync(file.path, JSON.stringify(remaining, null, 2) + "\n");
    console.log(`unrouted ${displayPath(file.path)}`);
  }
  rmSync(backup, { force: true });
}

/**
 * Remove only the managed block from a shell profile. Restoring the backup
 * would also throw away anything the user added after `aap route --write`.
 */
function undoShellProfile(path: string, existed: boolean): void {
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  const remaining = removeOllamaBlock(text);
  if (remaining === text) return;

  if (!existed && remaining.trim().length === 0) {
    rmSync(path, { force: true });
  } else {
    writeFileSync(path, remaining);
  }
  // The backup was a safety net for the edit we just reverted; keeping it would
  // leave a stale copy of the profile next to the real one.
  rmSync(path + BACKUP_SUFFIX, { force: true });
  console.log(`removed  aap's ollama block from ${displayPath(path)}`);
}

function readMarker(path: string): Marker | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Marker;
  } catch {
    return null;
  }
}

function markerPathFor(home: string): string {
  return `${home}/.aap/routing.json`;
}

/** Parsed config, `null` when the file doesn't exist, `"broken"` when invalid. */
function readJson(path: string): Record<string, unknown> | null | "broken" {
  if (!existsSync(path)) return null;
  try {
    // Client configs (notably opencode's) may be JSONC. Reads accept comments;
    // writes stay strict JSON and keep the original as a backup.
    const parsed = parseJsonc(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return "broken";
    return parsed as Record<string, unknown>;
  } catch {
    return "broken";
  }
}

function allowedOriginsFor(
  origin: string,
  providers: Readonly<Record<string, { upstream: string }>>,
  home: string,
): Set<string> {
  const allowed = new Set(originVariants(origin));
  const marker = readMarker(markerPathFor(home));
  if (marker?.origin) {
    for (const variant of originVariants(marker.origin)) allowed.add(variant);
  }
  for (const provider of Object.values(providers)) {
    for (const variant of originVariants(provider.upstream))
      allowed.add(variant);
  }
  return allowed;
}

/** `127.0.0.1`, `localhost` and `[::1]` name the same proxy. */
function originVariants(origin: string): string[] {
  const url = originOfUrl(origin);
  if (url === null) return [];
  const parsed = new URL(origin);
  if (
    parsed.hostname !== "127.0.0.1" &&
    parsed.hostname !== "localhost" &&
    parsed.hostname !== "::1" &&
    parsed.hostname !== "[::1]"
  ) {
    return [url];
  }
  const port = parsed.port ? `:${parsed.port}` : "";
  return [
    ...new Set([
      url,
      `http://127.0.0.1${port}`,
      `http://localhost${port}`,
      `http://[::1]${port}`,
    ]),
  ];
}

/** Project-local config can override the user-level file `aap` writes. */
function projectConfigNotes(client: ClientId): string[] {
  const cwd = process.cwd();
  const names =
    client === "opencode"
      ? ["opencode.json", "opencode.jsonc"]
      : client === "claude"
        ? [".claude/settings.json", ".claude/settings.local.json"]
        : [];
  return names
    .map((name) => join(cwd, name))
    .filter((path) => existsSync(path))
    .map(
      (path) =>
        `${displayPath(path)} is a project config and may override these settings for this project`,
    );
}

/** Non-fatal warnings about sibling config files the client may also load. */
function alternateNotes(
  client: ClientId,
  primaryPath: string,
  home: string,
): string[] {
  const notes: string[] = [];
  for (const path of alternateConfigPaths(client, home, process.env)) {
    if (path === primaryPath || !existsSync(path)) continue;
    notes.push(
      `${displayPath(path)} also exists; aap writes ${displayPath(primaryPath)} — check that it does not override these providers`,
    );
  }
  return notes;
}

function summarizePatch(
  client: ClientId,
  patch: Record<string, unknown>,
): string {
  if (client === "claude") {
    const env = isRecord(patch.env) ? Object.keys(patch.env) : [];
    const extra = Object.keys(patch).filter((key) => key !== "env");
    return [...env, ...extra].join(", ");
  }
  if (client === "opencode" || client === "pi") {
    const providers = client === "opencode" ? patch.provider : patch.providers;
    const names = isRecord(providers) ? Object.keys(providers) : [];
    return names.length > 0
      ? `base URLs for ${names.join(", ")}`
      : JSON.stringify(patch);
  }
  return JSON.stringify(patch);
}

function formatConflict(conflict: RoutingConflict): string {
  return `${conflict.path.join(".")} already points at ${conflict.current} (would become ${conflict.next})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateLabel(
  client: ClientId,
  existing: Record<string, unknown> | null,
  routed: boolean,
  origin: string,
): string {
  if (existing === null) return "no config file yet (it will be created)";
  if (routed) return "routed";
  if (pointsElsewhere(existing) && isRouted(client, existing, origin)) {
    return "partially routed — a configured provider is missing (will be added)";
  }
  if (pointsElsewhere(existing)) return "routes somewhere else — not routed";
  return `not routed (proxy is ${origin})`;
}

function pointsElsewhere(config: unknown): boolean {
  const hits: string[] = [];
  const walk = (value: unknown, depth = 0): void => {
    if (depth > 8) return;
    if (typeof value === "string") {
      if (/^https?:\/\//.test(value)) hits.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  walk(config);
  return hits.length > 0;
}

function label(client: ClientId): string {
  return {
    claude: "claude-code",
    opencode: "opencode",
    pi: "pi",
    ollama: "ollama",
  }[client].padEnd(11);
}

function displayPath(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
