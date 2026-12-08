import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openStore,
  runCappedQuery,
  QUERY_MAX_CHARS,
  QUERY_MAX_ROWS,
  QUERY_MAX_ROWS_CEILING,
  type Store,
} from "./index.js";

const dirs: string[] = [];

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aap-capped-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  let dir: string | undefined;
  while ((dir = dirs.pop())) rmSync(dir, { recursive: true, force: true });
});

function seedRequests(store: Store, count: number): void {
  store.upsertSession({
    id: "s1",
    client: "claude",
    cwd: "/repo",
    repo: null,
    startedAt: "2026-01-01T00:00:00Z",
  });
  for (let i = 0; i < count; i++) {
    const id = `r${i}`;
    store.insertRequest({
      id,
      sessionId: "s1",
      provider: "anthropic",
      method: "POST",
      path: `/s1/anthropic/v1/messages`,
      traceFile: `/tmp/${id}.ndjson`,
      startedAt: new Date(
        Date.UTC(2026, 0, 1, 0, 0, 0) + i * 60_000,
      ).toISOString(),
    });
    store.finishRequest(id, {
      status: 200,
      latencyMs: 100,
      requestBytes: 10,
      responseBytes: 20,
      endedAt: new Date(
        Date.UTC(2026, 0, 1, 0, 0, 0) + i * 60_000 + 100,
      ).toISOString(),
      error: null,
    });
  }
}

describe("runCappedQuery", () => {
  it("caps SELECT * FROM requests and appends a truncation marker", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, QUERY_MAX_ROWS + 5);

    const result = runCappedQuery(store, "SELECT id FROM requests");
    store.close();

    expect(result.totalRows).toBe(QUERY_MAX_ROWS + 5);
    expect(result.returnedRows).toBe(QUERY_MAX_ROWS);
    expect(result.truncated).toBe(true);
    expect(result.marker).toContain(
      `returned ${QUERY_MAX_ROWS} of ${QUERY_MAX_ROWS + 5} rows`,
    );
    expect(result.text.endsWith(result.marker!)).toBe(true);
    expect(result.text).toContain("--- TRUNCATED:");
    // The JSON body is still valid up to the marker line.
    const body = result.text.split("\n--- TRUNCATED:")[0]!;
    expect(JSON.parse(body)).toHaveLength(QUERY_MAX_ROWS);
  });

  it("stops wide rows at the char cap before the row cap", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, QUERY_MAX_ROWS + 5);

    const result = runCappedQuery(store, "SELECT * FROM requests");
    store.close();

    // Full rows are ~360 chars each, so 8000 chars is ~22 of them — the char
    // cap is the binding one here, which is exactly why both caps exist.
    expect(result.truncated).toBe(true);
    expect(result.returnedRows).toBeLessThan(QUERY_MAX_ROWS);
    expect(result.marker).toContain(`of ${QUERY_MAX_ROWS + 5} rows`);
    expect(result.text.length).toBeLessThan(QUERY_MAX_CHARS);
  });

  it("returns the whole result untouched when it fits", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, 3);

    const result = runCappedQuery(store, "SELECT id FROM requests");
    store.close();

    expect(result.truncated).toBe(false);
    expect(result.marker).toBeNull();
    expect(result.text).toBe(
      JSON.stringify([{ id: "r0" }, { id: "r1" }, { id: "r2" }]),
    );
  });

  it("honours max_rows and clamps it to the ceiling", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, 10);

    const small = runCappedQuery(store, "SELECT id FROM requests", {
      maxRows: 2,
    });
    expect(small.returnedRows).toBe(2);
    expect(small.marker).toContain("max_rows=2");

    const huge = runCappedQuery(store, "SELECT id FROM requests", {
      maxRows: 1_000_000,
    });
    expect(huge.truncated).toBe(false);
    expect(huge.returnedRows).toBe(10);
    expect(QUERY_MAX_ROWS_CEILING).toBe(1_000);
    store.close();
  });

  it("caps on characters when rows are wide", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, 5);

    const result = runCappedQuery(
      store,
      "SELECT id, hex(randomblob(400)) AS blob FROM requests",
      { maxChars: 500 },
    );
    store.close();

    expect(result.truncated).toBe(true);
    expect(result.returnedRows).toBeLessThan(5);
    expect(result.marker).toContain("max_chars=500");
    expect(result.marker).toContain("chars dropped");
    expect(result.text.length).toBeLessThan(QUERY_MAX_CHARS);
  });

  it("rejects anything that is not a single read-only SELECT", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, 1);

    expect(() => runCappedQuery(store, "DELETE FROM requests")).toThrow(
      /read-only SELECT/,
    );
    expect(() =>
      runCappedQuery(store, "SELECT 1; DROP TABLE requests"),
    ).toThrow(/read-only SELECT/);
    store.close();
  });
});

describe("schema views", () => {
  it("exposes the v_* views with usable definitions", () => {
    const dir = tmpDir();
    const store = openStore(dir);
    seedRequests(store, 3);
    store.upsertSession({
      id: "s2",
      client: "opencode",
      cwd: "/other",
      repo: null,
      startedAt: "2026-01-02T00:00:00Z",
    });

    expect(store.listViews()).toEqual(
      expect.arrayContaining([
        "v_idle_gaps",
        "v_model_usage",
        "v_request_detail",
        "v_session_summary",
        "v_tool_breakdown",
      ]),
    );

    const summary = store.rawQuery("SELECT * FROM v_session_summary");
    expect(summary).toHaveLength(2);
    const first = summary.find(
      (row) => (row as { session_id: string }).session_id === "s1",
    ) as { request_count: number; error_requests: number };
    expect(first.request_count).toBe(3);
    expect(first.error_requests).toBe(0);

    // Three requests one minute apart → two 60s idle gaps.
    const gaps = store.rawQuery("SELECT gap_ms FROM v_idle_gaps");
    expect(gaps).toHaveLength(2);
    expect((gaps[0] as { gap_ms: number }).gap_ms).toBe(60_000);

    const detail = store.rawQuery("SELECT * FROM v_request_detail");
    expect(detail).toHaveLength(3);
    const models = store.rawQuery("SELECT * FROM v_model_usage");
    expect(models).toHaveLength(1);

    store.close();
  });
});
