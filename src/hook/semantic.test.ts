import { describe, expect, it } from "vitest";
import {
  budgetLines,
  collapseRepeats,
  compactDiff,
  isDiagnosticLine,
} from "./semantic.js";

describe("collapseRepeats", () => {
  it("keeps first-seen order and counts repeats", () => {
    expect(collapseRepeats(["a", "b", "a", "a", "c", "b"])).toEqual([
      "a  ×3",
      "b  ×2",
      "c",
    ]);
  });

  it("never merges diagnostics", () => {
    const lines = ["error: first failure", "error: second failure", "ok", "ok"];
    expect(collapseRepeats(lines, { skip: isDiagnosticLine })).toEqual([
      "error: first failure",
      "error: second failure",
      "ok  ×2",
    ]);
  });

  it("treats trailing whitespace as noise", () => {
    expect(collapseRepeats(["x  ", "x"])).toEqual(["x  ×2"]);
  });
});

describe("isDiagnosticLine", () => {
  it("recognises the usual failure shapes", () => {
    expect(isDiagnosticLine("FAIL tests/a.test.ts")).toBe(true);
    expect(isDiagnosticLine("error: cannot find module")).toBe(true);
    expect(isDiagnosticLine("Traceback (most recent call last):")).toBe(true);
    expect(isDiagnosticLine("panic: runtime error")).toBe(true);
    expect(isDiagnosticLine("  ok 12 - passes")).toBe(false);
  });
});

describe("budgetLines", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);

  it("returns everything under the budget", () => {
    expect(budgetLines(["a", "b"], { max: 5 })).toEqual(["a", "b"]);
  });

  it("keeps head and tail with an explicit marker", () => {
    const out = budgetLines(lines, { max: 10, head: 4, tail: 4 });
    expect(out).toHaveLength(9);
    expect(out[0]).toBe("line 0");
    expect(out.at(-1)).toBe("line 99");
    expect(out.join("\n")).toContain("truncated: 92 lines");
  });

  it("keeps a diagnostic from the omitted middle", () => {
    const withError = [...lines];
    withError[50] = "error: something broke";
    const out = budgetLines(withError, {
      max: 10,
      head: 3,
      tail: 3,
      keep: isDiagnosticLine,
    });
    expect(out.join("\n")).toContain("error: something broke");
    expect(out.length).toBeLessThanOrEqual(10);
  });

  it("never exceeds the budget, even when every line is important", () => {
    const out = budgetLines(lines, {
      max: 8,
      head: 2,
      tail: 2,
      keep: () => true,
    });
    expect(out.length).toBeLessThanOrEqual(8);
  });
});

describe("compactDiff", () => {
  const context = Array.from({ length: 20 }, (_, i) => ` unchanged ${i}`);

  it("caps unchanged context and keeps changed lines", () => {
    const input = [
      "diff --git a/x.ts b/x.ts",
      "index 111..222 100644",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,20 +1,21 @@",
      ...context.slice(0, 10),
      "-old line",
      "+new line",
      ...context.slice(10),
    ].join("\n");

    const out = compactDiff(input, { maxContext: 2 });
    expect(out).toContain("-old line");
    expect(out).toContain("+new line");
    expect(out).toContain("@@ -1,20 +1,21 @@");
    expect(out).toContain("unchanged lines omitted");
    // Context before the change is capped to 2, so most of the 10 are gone.
    expect(out.split("\n")).not.toContain(" unchanged 9");
  });

  it("leaves text outside a diff untouched", () => {
    const input = "commit abc\n\n   long message context 1\n   context 2";
    expect(compactDiff(input)).toBe(input);
  });

  it("caps the total output size", () => {
    const input = Array.from({ length: 200 }, (_, i) => `+line ${i}`).join(
      "\n",
    );
    const out = compactDiff(input, { maxLines: 100 });
    expect(out).toContain("... (truncated)");
    expect(out.split("\n").length).toBeLessThanOrEqual(101);
  });
});
