/**
 * Semantic line handling for the shell hooks.
 *
 * The first version of the filters truncated positionally (`head`/`tail`),
 * which is the lossy form: a blind tail can drop the one diagnostic line that
 * mattered. These helpers keep the meaning instead:
 *
 * - `collapseRepeats` turns `line, line, line` into `line ×3`.
 * - `budgetLines` keeps the head, the tail and anything matching a predicate.
 * - `compactDiff` drops unchanged context, never a changed line.
 */

export interface BudgetOptions {
  /** Maximum lines in the result, omission markers included. */
  max: number;
  /** Lines kept from the start. Defaults to two thirds of `max`. */
  head?: number;
  /** Lines kept from the end. Defaults to the rest. */
  tail?: number;
  /** Always keep these lines (e.g. errors), even in the omitted middle. */
  keep?: (line: string, index: number) => boolean;
}

const ERROR_LINE =
  /(^|\b)(error|fatal|exception|fail|failed|failure|panic|traceback|segfault)(\b|:)/i;

/** Does this line look like something a human must not lose? */
export function isDiagnosticLine(line: string): boolean {
  return ERROR_LINE.test(line);
}

/** Collapse exact repeats into `line ×N`, preserving first-seen order. */
export function collapseRepeats(
  lines: readonly string[],
  opts: { skip?: (line: string) => boolean } = {},
): string[] {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const line of lines) {
    if (opts.skip?.(line)) {
      // Diagnostics are never merged: `error ×7` hides seven different fixes.
      order.push(line);
      continue;
    }
    const key = line.trimEnd();
    if (!counts.has(key)) order.push(key);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return order.map((line) => {
    const count = counts.get(line) ?? 1;
    return count > 1 ? `${line}  ×${count}` : line;
  });
}

/**
 * Keep at most `max` lines: the head, the tail, and every line `keep` accepts.
 * Omitted runs are replaced with a marker that says how many lines went.
 */
export function budgetLines(
  input: readonly string[],
  opts: BudgetOptions,
): string[] {
  const total = input.length;
  if (total <= opts.max) return [...input];

  const head = Math.max(0, opts.head ?? Math.floor(opts.max * 0.66));
  const reserved = 1; // one marker in the common case
  const tail = Math.max(0, opts.tail ?? opts.max - head - reserved);

  const keep = new Set<number>();
  for (let i = 0; i < Math.min(head, total); i++) keep.add(i);
  for (let i = Math.max(head, total - tail); i < total; i++) keep.add(i);
  if (opts.keep) {
    for (let i = 0; i < total; i++) {
      if (!keep.has(i) && opts.keep(input[i]!, i)) keep.add(i);
    }
  }

  // Never exceed the budget: drop the least important kept lines from the
  // middle first, then the tail, then the head.
  const kept = [...keep].sort((a, b) => a - b);
  const budget = Math.max(1, opts.max);
  while (kept.length > budget - 1) {
    const middle = kept.findIndex((i) => i >= head && i < total - tail);
    if (middle >= 0) kept.splice(middle, 1);
    else if (kept.length > 1) kept.pop();
    else break;
  }

  const out: string[] = [];
  let previous = -1;
  for (const index of kept) {
    const gap = index - previous - 1;
    if (gap > 0)
      out.push(`... (truncated: ${gap} line${gap === 1 ? "" : "s"})`);
    out.push(input[index]!);
    previous = index;
  }
  const rest = total - previous - 1;
  if (rest > 0)
    out.push(`... (truncated: ${rest} line${rest === 1 ? "" : "s"})`);
  return out;
}

/**
 * Compact a unified diff by capping unchanged context lines per hunk.
 * Changed lines (`+`/`-`), hunk headers and file headers always survive.
 */
export function compactDiff(
  text: string,
  opts: { maxContext?: number; maxLines?: number } = {},
): string {
  const maxContext = opts.maxContext ?? 2;
  const maxLines = opts.maxLines ?? 100;
  const lines = text.split("\n");
  const out: string[] = [];
  let inDiff = false;
  let context = 0;
  let omitted = 0;

  const flush = (): void => {
    if (omitted > 0) {
      out.push(
        `… (${omitted} unchanged line${omitted === 1 ? "" : "s"} omitted)`,
      );
      omitted = 0;
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      flush();
      inDiff = true;
      context = 0;
      out.push(line);
      continue;
    }
    if (!inDiff) {
      out.push(line);
      continue;
    }
    if (
      line.startsWith("+") ||
      line.startsWith("-") ||
      line.startsWith("@@") ||
      line.startsWith("\\ No newline") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("Binary files") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ")
    ) {
      flush();
      context = 0;
      out.push(line);
      continue;
    }
    if (line.startsWith(" ")) {
      if (context < maxContext) {
        out.push(line);
        context++;
      } else {
        omitted++;
      }
      continue;
    }
    // Anything else inside a diff (rare) is kept as-is.
    flush();
    out.push(line);
  }
  flush();

  if (out.length > maxLines) {
    return [...out.slice(0, maxLines), "... (truncated)"].join("\n");
  }
  return out.join("\n");
}
