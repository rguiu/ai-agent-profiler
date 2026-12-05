import { describe, expect, it } from "vitest";
import { parseJsonc, stripJsonc } from "./jsonc.js";

describe("parseJsonc", () => {
  it("accepts line and block comments", () => {
    const text = `{
      // the schema is optional
      "a": 1, /* inline */
      "b": "http://example.com//not-a-comment"
    }`;
    expect(parseJsonc(text)).toEqual({
      a: 1,
      b: "http://example.com//not-a-comment",
    });
  });

  it("accepts trailing commas", () => {
    expect(parseJsonc(`{"a": [1, 2,], "b": {"c": 3,},}`)).toEqual({
      a: [1, 2],
      b: { c: 3 },
    });
  });

  it("keeps strings that look like comments or trailing commas", () => {
    expect(parseJsonc(`{"a": "/* x */", "b": ",}"}`)).toEqual({
      a: "/* x */",
      b: ",}",
    });
    expect(parseJsonc(`{"a": "quote \\" // still a string"}`)).toEqual({
      a: 'quote " // still a string',
    });
  });

  it("still rejects genuinely broken JSON", () => {
    expect(() => parseJsonc(`{"a": }`)).toThrow();
  });
});

describe("stripJsonc", () => {
  it("removes comments but leaves the rest intact", () => {
    expect(stripJsonc(`{\n// x\n"a": 1\n}`)).toBe(`{\n\n"a": 1\n}`);
  });
});
