import { describe, expect, it } from "vitest";
import { parseComparisonDimension } from "./dimensions.js";

describe("parseComparisonDimension", () => {
  it("accepts the simple dimensions", () => {
    for (const dim of [
      "model",
      "client",
      "provider",
      "project",
      "harness",
      "kind",
    ]) {
      expect(parseComparisonDimension(dim)).toBe(dim);
    }
  });

  it("normalises meta.<tag> and meta:<tag>", () => {
    expect(parseComparisonDimension("meta.agent")).toBe("meta:agent");
    expect(parseComparisonDimension("meta:task")).toBe("meta:task");
  });

  it("rejects unknown dimensions and unsafe tags", () => {
    expect(() => parseComparisonDimension("banana")).toThrow(/Unknown/);
    expect(() => parseComparisonDimension("meta.a'b")).toThrow(/Invalid/);
  });
});
