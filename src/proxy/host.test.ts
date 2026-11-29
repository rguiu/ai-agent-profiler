import { describe, expect, it } from "vitest";
import { isAllowedHost } from "./host.js";

describe("isAllowedHost", () => {
  it("allows loopback names on a loopback bind", () => {
    for (const host of [
      "localhost",
      "localhost:8080",
      "127.0.0.1:8080",
      "127.0.0.1",
      "[::1]:8080",
      "intr-123.localhost:8080",
    ]) {
      expect(isAllowedHost(host, "127.0.0.1")).toBe(true);
    }
  });

  it("rejects a rebinding hostname on a loopback bind", () => {
    expect(isAllowedHost("evil.example:8080", "127.0.0.1")).toBe(false);
    expect(isAllowedHost("192.168.1.5:8080", "127.0.0.1")).toBe(false);
    expect(isAllowedHost(undefined, "127.0.0.1")).toBe(false);
    expect(isAllowedHost("", "127.0.0.1")).toBe(false);
  });

  it("allows the explicitly configured host", () => {
    expect(isAllowedHost("proxy.internal:8080", "proxy.internal")).toBe(true);
  });

  it("does not break an intentional wildcard bind", () => {
    expect(isAllowedHost("192.168.1.5:8080", "0.0.0.0")).toBe(true);
    expect(isAllowedHost("aap.internal:8080", "::")).toBe(true);
  });
});
