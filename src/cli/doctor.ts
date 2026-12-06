import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { loadConfig } from "../config/index.js";
import { openStore } from "../store/index.js";

type Level = "ok" | "warn" | "fail";
interface Check {
  name: string;
  level: Level;
  detail: string;
  fix?: string;
}

function checkPort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

function hasBinary(name: string): boolean {
  try {
    execFileSync("which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function modeCheck(dir: string): Check {
  try {
    const mode = statSync(dir).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return {
        name: "data permissions",
        level: "warn",
        detail: `${dir} is mode ${mode.toString(8)} (group/world accessible)`,
        fix: `chmod 700 ${dir}`,
      };
    }
    return {
      name: "data permissions",
      level: "ok",
      detail: `${dir} is private (${mode.toString(8)})`,
    };
  } catch (err) {
    return {
      name: "data permissions",
      level: "warn",
      detail: `cannot stat ${dir}: ${(err as Error).message}`,
    };
  }
}

export async function doctor(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const checks: Check[] = [];

  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node
    .split(".")
    .map(Number);
  const zstdCapable = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 15);
  const nodeLevel = nodeMajor < 22 ? "fail" : zstdCapable ? "ok" : "warn";
  checks.push({
    name: "node",
    level: nodeLevel,
    detail: `v${process.versions.node}`,
    fix:
      nodeLevel === "fail"
        ? "install Node 22 or newer (Node 22.15+ for zstd capture parsing)"
        : nodeLevel === "warn"
          ? "upgrade to Node 22.15+ for zstd response-body parsing; older Node falls back to gzip/br/deflate only"
          : undefined,
  });

  let config;
  try {
    config = loadConfig();
    checks.push({
      name: "config",
      level: "ok",
      detail: `${Object.keys(config.providers).length} provider(s), storage ${config.storage.dir}`,
    });
  } catch (err) {
    checks.push({
      name: "config",
      level: "fail",
      detail: (err as Error).message,
      fix: "run `aap install` or set AAP_CONFIG",
    });
    finish();
    return;
  }

  try {
    mkdirSync(config.storage.dir, { recursive: true });
    accessSync(config.storage.dir, constants.W_OK);
    checks.push({
      name: "storage",
      level: "ok",
      detail: `${config.storage.dir} is writable`,
    });
  } catch (err) {
    checks.push({
      name: "storage",
      level: "fail",
      detail: `cannot write ${config.storage.dir}: ${(err as Error).message}`,
      fix: "check ownership/permissions or set [storage] dir",
    });
  }

  checks.push(modeCheck(join(config.storage.dir)));

  const free = await checkPort(config.server.port, config.server.host);
  checks.push({
    name: "port",
    level: free ? "ok" : "warn",
    detail: free
      ? `${config.server.host}:${config.server.port} is free`
      : `${config.server.host}:${config.server.port} is in use (fine if aap serve is already running)`,
    fix: free ? undefined : "stop the other process or set [server] port",
  });

  if (
    config.server.host !== "127.0.0.1" &&
    config.server.host !== "localhost" &&
    config.server.host !== "::1"
  ) {
    checks.push({
      name: "bind address",
      level: "warn",
      detail: `${config.server.host} is not loopback; the API has no auth by default`,
      fix: "bind 127.0.0.1 or put a token-auth proxy in front",
    });
  }

  const store = openStore(config.storage.dir);
  try {
    const stats = store.stats();
    checks.push({
      name: "index",
      level: "ok",
      detail: `${stats.sessions} sessions, ${stats.requests} requests, $${stats.cost.toFixed(2)}`,
    });
    const models = store.modelCostStatus();
    const unpriced = models
      .filter((m) => m.model !== "(unknown)")
      .reduce((a, m) => a + m.unpriced, 0);
    const unknown = models
      .filter((m) => m.model === "(unknown)")
      .reduce((a, m) => a + m.unpriced, 0);
    if (unpriced > 0) {
      checks.push({
        name: "pricing",
        level: "warn",
        detail: `${unpriced} request(s) have tokens but no cost`,
        fix: "aap pricing check; add [pricing] entries or enable [cost] builtin",
      });
    } else {
      checks.push({
        name: "pricing",
        level: "ok",
        detail: `${models.length} model(s) priced`,
      });
    }
    if (unknown > 0) {
      checks.push({
        name: "capture",
        level: "warn",
        detail: `${unknown} request(s) have no model id`,
        fix: "aap health <session>; check aborted responses/encodings",
      });
    }
  } finally {
    store.close();
  }

  const agents = ["claude", "opencode", "pi", "ollama"].filter(hasBinary);
  checks.push({
    name: "agents",
    level: agents.length > 0 ? "ok" : "warn",
    detail:
      agents.length > 0
        ? `found: ${agents.join(", ")}`
        : "none of claude/opencode/pi/ollama found on PATH",
    fix: agents.length > 0 ? undefined : "install an agent or add it to PATH",
  });

  finish();

  function finish(): void {
    if (json) {
      console.log(JSON.stringify({ checks }, null, 2));
    } else {
      console.log("aap doctor");
      for (const check of checks) {
        const label =
          check.level === "ok"
            ? "ok  "
            : check.level === "warn"
              ? "warn"
              : "fail";
        console.log(`  ${label}  ${check.name.padEnd(18)} ${check.detail}`);
        if (check.fix) console.log(`        ${check.fix}`);
      }
      const failed = checks.filter((c) => c.level === "fail").length;
      const warned = checks.filter((c) => c.level === "warn").length;
      console.log(
        `\n${failed === 0 ? "No blocking problems." : `${failed} blocking problem(s).`} ${warned} warning(s).`,
      );
      if (failed > 0) process.exitCode = 1;
    }
  }
}
