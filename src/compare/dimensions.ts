import type { ComparisonDimension } from "../store/index.js";

export const SIMPLE_COMPARISON_DIMENSIONS = [
  "model",
  "client",
  "provider",
  "project",
  "harness",
  "kind",
] as const;

/**
 * Parse a user-facing dimension. Accepts `meta.<tag>` and `meta:<tag>` because
 * both read naturally on a CLI; the store only understands the colon form.
 */
export function parseComparisonDimension(value: string): ComparisonDimension {
  if ((SIMPLE_COMPARISON_DIMENSIONS as readonly string[]).includes(value)) {
    return value as ComparisonDimension;
  }
  if (value.startsWith("meta.") || value.startsWith("meta:")) {
    const key = value.slice("meta.".length);
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      throw new Error(`Invalid comparison tag "${key}"`);
    }
    return `meta:${key}`;
  }
  throw new Error(
    `Unknown comparison dimension "${value}" (use model, client, provider, project, harness, kind, or meta.<tag>)`,
  );
}
