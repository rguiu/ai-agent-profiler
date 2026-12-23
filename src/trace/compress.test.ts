import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../store/index.js";
import { compressTraces, DEFAULT_LIVE_WINDOW_MS } from "./compress.js";
import { decodeTrace, readTraceEventsSync } from "./read.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-compress-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-06-01T12:00:00Z");
const OLD = "2026-01-01T00:00:00Z";

function traceText(id: string): string {
  // Real traces carry base64 bodies; keep a few KB here so compression
  // actually pays off and the savings arithmetic is exercised.
  const body = JSON.stringify({
    type: "request_body",
    data: Buffer.from('{"messages":[{"role":"user","content":"hi"}]}').toString(
      "base64",
    ),
  });
  return (
    [
      JSON.stringify({ type: "request", requestId: id }),
      ...Array.from({ length: 40 }, () => body),
      JSON.stringify({ type: "end", status: 200 }),
    ].join("\n") + "\n"
  );
}

interface Fixture {
  store: Store;
  dir: string;
  traceFile: (name: string) => string;
}

function fixture(
  requests: Array<{ id: string; endedAt: string | null }>,
): Fixture {
  const dir = tmpDir();
  const store = openStore(dir);
  store.upsertSession({ id: "s1", startedAt: OLD });
  mkdirSync(join(dir, "traces", "s1"), { recursive: true });
  for (const req of requests) {
    const file = join(dir, "traces", "s1", `${req.id}.ndjson`);
    writeFileSync(file, traceText(req.id));
    utimesSync(
      file,
      new Date(NOW - 30 * 86_400_000),
      new Date(NOW - 30 * 86_400_000),
    );
    store.insertRequest({
      id: req.id,
      sessionId: "s1",
      provider: "anthropic",
      method: "POST",
      path: "/s1/anthropic/v1/messages",
      traceFile: file,
      startedAt: OLD,
    });
    if (req.endedAt) {
      store.finishRequest(req.id, {
        status: 200,
        latencyMs: 1,
        requestBytes: 1,
        responseBytes: 1,
        endedAt: req.endedAt,
        error: null,
      });
    }
  }
  return {
    store,
    dir,
    traceFile: (name) => join(dir, "traces", "s1", name),
  };
}

const OPTIONS = {
  olderThanMs: 7 * 86_400_000,
  level: 3,
  liveWindowMs: DEFAULT_LIVE_WINDOW_MS,
  dryRun: false,
  now: NOW,
};

describe("compressTraces", () => {
  it("compresses an old finished trace in place and keeps it readable", () => {
    const f = fixture([{ id: "r1", endedAt: OLD }]);
    const before = traceText("r1");

    const summary = compressTraces(f.store, OPTIONS);

    expect(summary.compressed).toBe(1);
    expect(summary.failed).toBe(0);
    expect(existsSync(f.traceFile("r1.ndjson"))).toBe(false);
    expect(existsSync(f.traceFile("r1.ndjson.zst"))).toBe(true);

    const stored = f.store.getRequest("r1")!;
    expect(stored.trace_file).toBe(f.traceFile("r1.ndjson.zst"));
    expect(readTraceEventsSync(stored.trace_file!)).toEqual(
      before
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    );
    expect(decodeTrace(readFileSync(stored.trace_file!)).toString()).toBe(
      before,
    );
    f.store.close();
  });

  it("skips a trace the proxy may still be writing", () => {
    const f = fixture([{ id: "live", endedAt: OLD }]);
    const file = f.traceFile("live.ndjson");
    utimesSync(file, new Date(NOW), new Date(NOW));

    const summary = compressTraces(f.store, OPTIONS);

    expect(summary.compressed).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(existsSync(file)).toBe(true);
    f.store.close();
  });

  it("skips unfinished requests", () => {
    const f = fixture([{ id: "open", endedAt: null }]);

    const summary = compressTraces(f.store, OPTIONS);

    expect(summary.candidates).toBe(0);
    expect(existsSync(f.traceFile("open.ndjson"))).toBe(true);
    f.store.close();
  });

  it("skips requests newer than the retention cutoff", () => {
    const f = fixture([{ id: "new", endedAt: "2026-05-31T00:00:00Z" }]);

    const summary = compressTraces(f.store, OPTIONS);

    expect(summary.candidates).toBe(0);
    f.store.close();
  });

  it("reports savings without touching files on a dry run", () => {
    const f = fixture([{ id: "r1", endedAt: OLD }]);

    const summary = compressTraces(f.store, { ...OPTIONS, dryRun: true });

    expect(summary.compressed).toBe(1);
    expect(summary.bytesAfter).toBeLessThan(summary.bytesBefore);
    expect(existsSync(f.traceFile("r1.ndjson"))).toBe(true);
    expect(existsSync(f.traceFile("r1.ndjson.zst"))).toBe(false);
    f.store.close();
  });

  it("is idempotent: a second sweep skips already-compressed traces", () => {
    const f = fixture([{ id: "r1", endedAt: OLD }]);
    compressTraces(f.store, OPTIONS);

    const second = compressTraces(f.store, OPTIONS);

    expect(second.compressed).toBe(0);
    expect(second.skipped).toBe(1);
    expect(existsSync(f.traceFile("r1.ndjson.zst"))).toBe(true);
    f.store.close();
  });
});
