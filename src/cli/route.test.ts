import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { route } from "./route.js";

const CONFIG = `
[server]
port = 1
host = "127.0.0.1"

[providers.anthropic]
upstream = "https://api.anthropic.com"
`;

let home: string;
let configPath: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aap-route-home-"));
  configPath = join(home, "config.toml");
  writeFileSync(configPath, CONFIG);
  saved.HOME = process.env.HOME;
  saved.AAP_CONFIG = process.env.AAP_CONFIG;
  saved.SHELL = process.env.SHELL;
  saved.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  saved.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  process.env.AAP_CONFIG = configPath;
  process.env.SHELL = "/bin/zsh";
  // The patch reflects the ambient env; keep the test independent of the
  // developer's shell.
  delete process.env.ENABLE_TOOL_SEARCH;
  delete process.env.CLAUDE_CODE_AUTO_MODE_SERVER;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.HOME = saved.HOME;
  if (saved.AAP_CONFIG === undefined) delete process.env.AAP_CONFIG;
  else process.env.AAP_CONFIG = saved.AAP_CONFIG;
  if (saved.SHELL === undefined) delete process.env.SHELL;
  else process.env.SHELL = saved.SHELL;
  if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
  if (saved.CLAUDE_CONFIG_DIR === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
  }
  rmSync(home, { recursive: true, force: true });
});

function read(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

describe("aap route", () => {
  it("writes the client config and restores it on --undo", async () => {
    const settings = join(home, ".claude/settings.json");

    await route(["--write", "claude"]);
    const written = read(settings);
    expect(written.env).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic",
      ENABLE_TOOL_SEARCH: "true",
    });

    await route(["--undo"]);
    // The file did not exist before, so undo removes it again.
    expect(existsSync(settings)).toBe(false);
  });

  it("merges into an existing config and restores the original on --undo", async () => {
    const settings = join(home, ".claude/settings.json");
    const original = {
      $schema: "https://json.schemastore.org/claude-code-settings.json",
      permissions: { allow: ["Bash(npm test)"] },
      env: { FOO: "bar" },
    };
    writeJson(settings, original);

    await route(["--write", "claude"]);
    expect(read(settings)).toEqual({
      ...original,
      env: {
        FOO: "bar",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic",
        ENABLE_TOOL_SEARCH: "true",
      },
    });

    await route(["--undo"]);
    expect(read(settings)).toEqual(original);
  });

  it("is idempotent: writing twice keeps the pristine backup", async () => {
    const settings = join(home, ".claude/settings.json");
    await route(["--write", "claude"]);
    const first = readFileSync(settings, "utf8");

    await route(["--write", "claude"]);
    expect(readFileSync(settings, "utf8")).toBe(first);

    await route(["--undo"]);
    expect(existsSync(settings)).toBe(false);
  });

  it("adds a provider configured after the first run", async () => {
    const settings = join(home, ".claude/settings.json");
    await route(["--write", "claude"]);

    // The user adds a second provider. The file already points at the proxy,
    // so the old `isRouted` check would report "already routed" and skip it.
    writeFileSync(
      configPath,
      `${CONFIG}\n[providers.openai]\nupstream = "https://api.openai.com"\n`,
    );
    await route(["--write", "claude"]);
    expect(read(settings).env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic",
      OPENAI_BASE_URL: "http://127.0.0.1:1/openai",
    });

    await route(["--undo"]);
    expect(existsSync(settings)).toBe(false);
  });

  it("refuses to touch a config file it cannot parse", async () => {
    const settings = join(home, ".claude/settings.json");
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, "{ not json");

    await route(["--write", "claude"]);
    expect(readFileSync(settings, "utf8")).toBe("{ not json");
  });

  it("writes the optimisations and the 1h cache TTL", async () => {
    const settings = join(home, ".claude/settings.json");
    await route(["--write", "--cache-1h", "claude"]);
    expect(read(settings)).toEqual({
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic",
        ENABLE_TOOL_SEARCH: "true",
      },
      promptCacheTtl: "1h",
      subagentPromptCacheTtl: "1h",
    });
    await route(["--undo"]);
    expect(existsSync(settings)).toBe(false);
  });

  it("leaves a user's explicit opt-out alone", async () => {
    const settings = join(home, ".claude/settings.json");
    process.env.ENABLE_TOOL_SEARCH = "false";
    await route(["--write", "claude"]);
    expect(read(settings)).toEqual({
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic" },
    });
  });

  it("does nothing on --undo when nothing was applied", async () => {
    await expect(route(["--undo"])).resolves.toBeUndefined();
    expect(existsSync(join(home, ".claude/settings.json"))).toBe(false);
  });

  it("routes opencode and pi in their own config files", async () => {
    await route(["--write", "opencode", "pi"]);

    // `ollama-cloud` is a proxy built-in, but opencode resolves a model id to a
    // provider that must exist in its own config: `ollama-cloud/<model>` is in
    // its catalog, so without the entry the request goes straight to
    // ollama.com and the run is untraced.
    expect(read(join(home, ".config/opencode/opencode.json"))).toEqual({
      provider: {
        anthropic: { options: { baseURL: "http://127.0.0.1:1/anthropic/v1" } },
        "ollama-cloud": {
          options: { baseURL: "http://127.0.0.1:1/ollama-cloud/v1" },
        },
      },
    });
    expect(read(join(home, ".pi/agent/models.json"))).toEqual({
      providers: { anthropic: { baseUrl: "http://127.0.0.1:1/anthropic/v1" } },
    });

    await route(["--undo"]);
    expect(existsSync(join(home, ".config/opencode/opencode.json"))).toBe(
      false,
    );
    expect(existsSync(join(home, ".pi/agent/models.json"))).toBe(false);
  });
  it("keeps the built-in ollama-cloud out of the claude and pi configs", async () => {
    await route(["--write", "claude", "pi"]);

    // Claude Code and pi name the providers they route, so the built-in cannot
    // leak into their files the way it lands in opencode's provider map.
    expect(
      readFileSync(join(home, ".claude/settings.json"), "utf8"),
    ).not.toContain("ollama-cloud");
    expect(
      readFileSync(join(home, ".pi/agent/models.json"), "utf8"),
    ).not.toContain("ollama-cloud");
  });

  it("dialects the loopback when the server binds a wildcard address", async () => {
    writeFileSync(
      configPath,
      CONFIG.replace('host = "127.0.0.1"', 'host = "0.0.0.0"'),
    );

    await route(["--write", "claude"]);

    // 0.0.0.0 is a bind address; an agent cannot dial it on every platform.
    expect(read(join(home, ".claude/settings.json"))).toEqual({
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic",
        ENABLE_TOOL_SEARCH: "true",
      },
    });
  });

  it("undo removes only aap's keys, keeping edits made after routing", async () => {
    const settings = join(home, ".claude/settings.json");
    writeJson(settings, { env: { FOO: "bar" } });
    await route(["--write", "claude"]);

    // The user edits the same file after routing.
    const routed = read(settings);
    routed.permissions = { allow: ["Bash(npm test)"] };
    (routed.env as Record<string, string>).FOO = "baz";
    writeJson(settings, routed);

    await route(["--undo"]);
    expect(read(settings)).toEqual({
      env: { FOO: "baz" },
      permissions: { allow: ["Bash(npm test)"] },
    });
  });

  it("refuses to overwrite a foreign base URL unless --force", async () => {
    const settings = join(home, ".claude/settings.json");
    writeJson(settings, {
      env: { ANTHROPIC_BASE_URL: "https://gw.internal/v1" },
    });

    await route(["--write", "claude"]);
    expect(read(settings).env).toEqual({
      ANTHROPIC_BASE_URL: "https://gw.internal/v1",
    });

    await route(["--write", "--force", "claude"]);
    expect(read(settings).env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1/anthropic",
    });

    // Undo restores the gateway the user had before --force.
    await route(["--undo"]);
    expect(read(settings)).toEqual({
      env: { ANTHROPIC_BASE_URL: "https://gw.internal/v1" },
    });
  });

  it("merges into a JSONC config instead of calling it broken", async () => {
    const path = join(home, ".config/opencode/opencode.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `{\n  // keep the model\n  "model": "x",\n}\n`);

    await route(["--write", "opencode"]);
    const written = read(path);
    expect(written.model).toBe("x");
    expect(written.provider).toBeDefined();

    await route(["--undo"]);
    expect(read(path)).toEqual({ model: "x" });
  });

  it("routes opencode under XDG_CONFIG_HOME", async () => {
    process.env.XDG_CONFIG_HOME = join(home, "xdg");

    await route(["--write", "opencode"]);
    const path = join(home, "xdg/opencode/opencode.json");
    expect(existsSync(path)).toBe(true);

    await route(["--undo"]);
    expect(existsSync(path)).toBe(false);
  });

  it("emits machine-readable status with --json", async () => {
    await route(["--json", "claude"]);

    const raw = vi
      .mocked(console.log)
      .mock.calls.map((args) => args.map(String).join(" "))
      .join("\n");
    const parsed = JSON.parse(raw) as {
      clients: { client: string; state: string }[];
    };
    expect(parsed.clients[0]?.client).toBe("claude");
    expect(parsed.clients[0]?.state).toContain("no config file");
  });
});

describe("aap route ollama", () => {
  const profile = (): string => join(home, ".zshrc");

  it("routes `ollama launch` and direct HTTP clients, and undoes just its block", async () => {
    writeFileSync(profile(), "export EDITOR=vim\n");

    await route(["--write", "ollama"]);
    const written = readFileSync(profile(), "utf8");
    expect(written).toContain("export EDITOR=vim");
    expect(written).toContain("ollama() {");
    expect(written).toContain("OLLAMA_HOST='http://127.0.0.1:1'");
    // Clients that build their own request read this variable instead, so the
    // daemon route is traced too.
    expect(written).toContain("export OLLAMA_BASE_URL='http://127.0.0.1:1/v1'");
    // A bare export would also move `ollama serve`'s bind address.
    expect(written).not.toMatch(/^\s*export\s+OLLAMA_HOST=/m);

    await route(["--undo"]);
    expect(readFileSync(profile(), "utf8")).toBe("export EDITOR=vim\n");
  });

  it("upgrades a block written before OLLAMA_BASE_URL was exported", async () => {
    const legacy = [
      "# >>> aap route: ollama >>>",
      "ollama() {",
      '  if [ "$1" = "launch" ]; then',
      "    OLLAMA_HOST='http://127.0.0.1:1' command ollama \"$@\"",
      "  else",
      '    command ollama "$@"',
      "  fi",
      "}",
      "# <<< aap route: ollama <<<",
      "",
    ].join("\n");
    writeFileSync(profile(), legacy);

    await route(["--write", "ollama"]);
    const written = readFileSync(profile(), "utf8");

    expect(written).toContain("export OLLAMA_BASE_URL='http://127.0.0.1:1/v1'");
    expect(written.match(/aap route: ollama >>>/g)).toHaveLength(1);
  });

  it("is idempotent", async () => {
    await route(["--write", "ollama"]);
    const first = readFileSync(profile(), "utf8");

    await route(["--write", "ollama"]);
    expect(readFileSync(profile(), "utf8")).toBe(first);
  });

  it("moves its block when the proxy port changes", async () => {
    await route(["--write", "ollama"]);
    writeFileSync(configPath, CONFIG.replace("port = 1", "port = 2"));

    await route(["--write", "ollama"]);
    const written = readFileSync(profile(), "utf8");
    expect(written).toContain("OLLAMA_HOST='http://127.0.0.1:2'");
    expect(written).not.toContain("127.0.0.1:1'");
    expect(written.match(/aap route: ollama >>>/g)).toHaveLength(1);
  });

  it("removes a profile it created on --undo", async () => {
    await route(["--write", "ollama"]);
    expect(existsSync(profile())).toBe(true);

    await route(["--undo"]);
    expect(existsSync(profile())).toBe(false);
    expect(existsSync(`${profile()}.aap-backup`)).toBe(false);
  });

  it("does not edit a shell profile it cannot write", async () => {
    process.env.SHELL = "/usr/bin/tcsh";

    await route(["--write", "ollama"]);

    expect(existsSync(profile())).toBe(false);
    expect(existsSync(join(home, ".config/fish/config.fish"))).toBe(false);
  });

  it("writes fish syntax into the fish profile", async () => {
    process.env.SHELL = "/usr/bin/fish";

    await route(["--write", "ollama"]);

    const fish = join(home, ".config/fish/config.fish");
    const written = readFileSync(fish, "utf8");
    expect(written).toContain("set -gx OLLAMA_BASE_URL");
    expect(written).toContain("function ollama");

    await route(["--undo"]);
    expect(existsSync(fish)).toBe(false);
  });

  it("leaves a user's own matching export alone", async () => {
    writeFileSync(profile(), "export OLLAMA_HOST=http://127.0.0.1:1\n");

    await route(["--write", "ollama"]);

    expect(readFileSync(profile(), "utf8")).toBe(
      "export OLLAMA_HOST=http://127.0.0.1:1\n",
    );
  });
});
