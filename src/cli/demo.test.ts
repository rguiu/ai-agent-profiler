import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStore } from "../store/index.js";
import { demo, parseDemoArgs } from "./demo.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-demo-"));
  dirs.push(dir);
  return dir;
}

function capture(): { output: () => string } {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  return { output: () => lines.join("\n") };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseDemoArgs", () => {
  it("defaults to ~/.aap/demo", () => {
    expect(parseDemoArgs([], "/home/me")).toEqual({
      dir: "/home/me/.aap/demo",
      reset: false,
      json: false,
    });
  });

  it("honours overrides", () => {
    expect(
      parseDemoArgs(["--data-dir", "/tmp/x", "--reset", "--json"]),
    ).toEqual({ dir: "/tmp/x", reset: true, json: true });
  });
});

describe("aap demo", () => {
  it("seeds and parses a self-contained store", async () => {
    const dir = join(tmpDir(), "demo");
    const log = capture();

    await demo(["--data-dir", dir]);

    expect(log.output()).toContain("synthetic data");
    expect(log.output()).toContain("Repeated file reads");
    expect(log.output()).toContain("aap route --write");

    const store = openStore(join(dir, "data"));
    const stats = store.stats();
    const sessions = store.listSessions();
    store.close();

    expect(sessions).toHaveLength(2);
    expect(stats.requests).toBe(9);
    expect(stats.cost).toBeGreaterThan(0);
    expect(stats.cached_input_tokens).toBeGreaterThan(0);
  });

  it("is idempotent: a second run does not duplicate rows", async () => {
    const dir = join(tmpDir(), "demo");
    await demo(["--data-dir", dir]);
    capture();

    await demo(["--data-dir", dir]);

    const store = openStore(join(dir, "data"));
    const stats = store.stats();
    store.close();
    expect(stats.requests).toBe(9);
    expect(stats.sessions).toBe(2);
  });

  it("rebuilds the same data with --reset", async () => {
    const dir = join(tmpDir(), "demo");
    await demo(["--data-dir", dir]);

    const store = openStore(join(dir, "data"));
    store.deleteSession("demo-checkout");
    store.close();

    capture();
    await demo(["--data-dir", dir, "--reset"]);

    const reopened = openStore(join(dir, "data"));
    const stats = reopened.stats();
    reopened.close();
    expect(stats.requests).toBe(9);
    expect(stats.sessions).toBe(2);
  });

  it("emits machine-readable output with --json", async () => {
    const dir = join(tmpDir(), "demo");
    const log = capture();

    await demo(["--data-dir", dir, "--json"]);

    const payload = JSON.parse(log.output()) as {
      seeded: number;
      stats: { requests: number; cost: number };
      advice: { items: Array<{ title: string }> };
    };
    expect(payload.seeded).toBe(9);
    expect(payload.stats.requests).toBe(9);
    expect(payload.stats.cost).toBeGreaterThan(0);
    expect(payload.advice.items.length).toBeGreaterThan(0);
  });
});
