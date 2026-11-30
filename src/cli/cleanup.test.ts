import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSearchStore } from "../search/index.js";
import { openStore } from "../store/index.js";
import { cleanup } from "./cleanup.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-cleanup-"));
  dirs.push(dir);
  return dir;
}

function dataDir(root: string): string {
  return join(root, "data");
}

function writeConfig(root: string): void {
  writeFileSync(
    join(root, "config.toml"),
    `[storage]\ndir = "${dataDir(root)}"\n\n[providers.anthropic]\nupstream = "https://api.anthropic.com"\n`,
  );
  process.env.AAP_CONFIG = join(root, "config.toml");
}

interface SeedOptions {
  id: string;
  ageDays?: number;
  requests?: number;
}

function seed(root: string, opts: SeedOptions): void {
  const store = openStore(dataDir(root));
  const started = new Date(Date.now() - (opts.ageDays ?? 0) * 86_400_000);
  store.upsertSession({
    id: opts.id,
    client: "claude-code",
    startedAt: started.toISOString(),
  });
  for (let i = 0; i < (opts.requests ?? 1); i++) {
    const traceFile = join(dataDir(root), "traces", opts.id, `r${i}.ndjson`);
    mkdirSync(join(dataDir(root), "traces", opts.id), { recursive: true });
    writeFileSync(traceFile, "{}\n");
    store.insertRequest({
      id: `${opts.id}-r${i}`,
      sessionId: opts.id,
      provider: "anthropic",
      method: "POST",
      path: "/v1/messages",
      traceFile,
      startedAt: started.toISOString(),
    });
    store.finishRequest(`${opts.id}-r${i}`, {
      status: 200,
      latencyMs: 1,
      requestBytes: 1,
      responseBytes: 1,
      endedAt: started.toISOString(),
      error: null,
    });
  }
  store.close();

  // upsertSession stamps last_seen_at = now; backdate it so the age filter sees
  // a session of the intended age.
  const db = new Database(join(dataDir(root), "aap.sqlite"));
  db.prepare(
    "UPDATE sessions SET started_at = ?, last_seen_at = ? WHERE id = ?",
  ).run(started.toISOString(), started.toISOString(), opts.id);
  db.close();
}

function sessionIds(root: string): string[] {
  const store = openStore(dataDir(root));
  const ids = store.listSessions().map((s) => s.id);
  store.close();
  return ids;
}

function capture(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  return lines;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.AAP_CONFIG;
  process.exitCode = 0;
});

describe("aap cleanup: age", () => {
  it("defaults to 90 days, so a 60-day session survives --all", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-60d", ageDays: 60 });
    seed(root, { id: "sess-200d", ageDays: 200 });
    capture();

    cleanup(["--all"]);

    const ids = sessionIds(root);
    expect(ids).toContain("sess-60d");
    expect(ids).not.toContain("sess-200d");
  });

  it("deletes the trace dir of an expired session, and only that one", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-old", ageDays: 200 });
    seed(root, { id: "sess-new" });
    capture();

    cleanup(["--older-than", "90d"]);

    expect(existsSync(join(dataDir(root), "traces", "sess-old"))).toBe(false);
    expect(existsSync(join(dataDir(root), "traces", "sess-new"))).toBe(true);
  });

  it("drops the search-index chunks of a deleted session", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-old", ageDays: 200 });
    const search = openSearchStore(dataDir(root));
    search.indexRequest(
      "old-request",
      {
        requestId: "old-request",
        sessionId: "sess-old",
        ts: null,
        model: null,
        provider: null,
        requestKind: null,
        repo: null,
        cwd: null,
        client: "claude-import",
      },
      [
        {
          chunkUid: "old-request:0:0",
          kind: "prompt",
          role: "user",
          toolName: null,
          filePath: null,
          isError: false,
          contentHash: "hash",
          text: "deletable text",
        },
      ],
    );
    search.close();
    capture();

    cleanup(["--older-than", "90d"]);

    const db = new Database(join(dataDir(root), "search.sqlite"), {
      readonly: true,
    });
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM chunks WHERE session_id = ?")
      .get("sess-old") as { n: number };
    db.close();
    expect(row.n).toBe(0);
  });

  it("--dry-run reports without deleting", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-old", ageDays: 200 });
    const lines = capture();

    cleanup(["--older-than", "90d", "--dry-run"]);

    expect(lines.join("\n")).toContain("[dry-run]");
    expect(lines.join("\n")).toContain("Sessions older than");
    expect(sessionIds(root)).toContain("sess-old");
    expect(existsSync(join(dataDir(root), "traces", "sess-old"))).toBe(true);
  });
});

describe("aap cleanup: other modes", () => {
  it("--keep removes everything but the N most recent", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-old", ageDays: 10 });
    seed(root, { id: "sess-mid", ageDays: 5 });
    seed(root, { id: "sess-new", ageDays: 1 });
    capture();

    cleanup(["--keep", "2"]);

    expect(sessionIds(root).sort()).toEqual(["sess-mid", "sess-new"]);
  });

  it("--empty removes sessions with no requests", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-empty", requests: 0 });
    seed(root, { id: "sess-full" });
    capture();

    cleanup(["--empty"]);

    expect(sessionIds(root)).toEqual(["sess-full"]);
  });

  it("--orphaned removes trace dirs and files the store does not know", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-live" });
    const traces = join(dataDir(root), "traces");
    mkdirSync(join(traces, "ghost"), { recursive: true });
    writeFileSync(join(traces, "ghost", "x.ndjson"), "{}\n");
    writeFileSync(join(traces, "sess-live", "stray.ndjson"), "{}\n");
    capture();

    cleanup(["--orphaned"]);

    expect(existsSync(join(traces, "ghost"))).toBe(false);
    expect(existsSync(join(traces, "sess-live", "stray.ndjson"))).toBe(false);
    expect(existsSync(join(traces, "sess-live", "r0.ndjson"))).toBe(true);
  });
});

describe("aap cleanup: usage", () => {
  it("prints usage and fails when no mode is given", () => {
    const root = tmpDir();
    writeConfig(root);
    seed(root, { id: "sess-live" });
    const lines = capture();

    cleanup([]);

    expect(lines.join("\n")).toContain("Usage: aap cleanup");
    expect(lines.join("\n")).toContain("default: 90d");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});
