import { describe, expect, it } from "vitest";
import type { SessionHealth } from "../health/index.js";
import { aggregateAdvice } from "./index.js";

function health(
  sessionId: string,
  issues: SessionHealth["issues"],
): SessionHealth {
  return {
    sessionId,
    status: "warning",
    score: 50,
    requests: 10,
    cacheHitRate: 0.5,
    unpriced: 0,
    errors: 0,
    issues,
  };
}

describe("aggregateAdvice", () => {
  it("groups the same rule across sessions and ranks by severity", () => {
    const items = aggregateAdvice([
      {
        sessionId: "s1",
        health: health("s1", [
          {
            id: "cache_regeneration",
            severity: "warn",
            title: "Cache regenerated (~10,000 excess tokens)",
            detail: "d1",
          },
          {
            id: "rec:high_amplification",
            severity: "warn",
            title: "bash results added tokens",
            detail: "d2",
          },
        ]),
      },
      {
        sessionId: "s2",
        health: health("s2", [
          {
            id: "cache_regeneration",
            severity: "warn",
            title: "Cache regenerated (~20,000 excess tokens)",
            detail: "d3",
          },
          {
            id: "request_errors",
            severity: "error",
            title: "2 requests failed",
            detail: "d4",
            requestIds: ["r1"],
          },
        ]),
      },
    ]);

    expect(items.map((i) => i.id)).toEqual([
      "request_errors",
      "cache_regeneration",
      "rec:high_amplification",
    ]);
    const cache = items.find((i) => i.id === "cache_regeneration")!;
    expect(cache.sessions).toEqual(["s1", "s2"]);
    expect(cache.occurrences).toBe(2);
    expect(cache.title).toBe("Prompt-cache regenerations");
    const amp = items.find((i) => i.id === "rec:high_amplification")!;
    expect(amp.title).toBe("Tool output amplification");
  });

  it("caps example request ids", () => {
    const items = aggregateAdvice([
      {
        sessionId: "s1",
        health: health("s1", [
          {
            id: "request_errors",
            severity: "error",
            title: "errors",
            detail: "d",
            requestIds: ["r1", "r2", "r3", "r4"],
          },
        ]),
      },
    ]);
    expect(items[0]?.requestIds).toEqual(["r1", "r2", "r3"]);
  });
});
