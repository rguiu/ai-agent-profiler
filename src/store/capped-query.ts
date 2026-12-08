import type { Store } from "./store.js";

// A raw SELECT against `requests` is 10k+ rows and blows an agent's context in
// one call. The MCP `query` tool is the only way in by default, so the cap
// lives here rather than per tool.
export const QUERY_MAX_ROWS = 200;
export const QUERY_MAX_CHARS = 8_000;
// A model may ask for more rows, but not for "everything" — that is the
// failure mode this cap exists to stop.
export const QUERY_MAX_ROWS_CEILING = 1_000;

export interface CappedQueryOptions {
  maxRows?: number;
  maxChars?: number;
}

export interface CappedQueryResult {
  /** JSON array of the rows that fit, followed by the truncation marker. */
  text: string;
  rows: unknown[];
  returnedRows: number;
  totalRows: number;
  truncated: boolean;
  /** Null when the whole result fit. */
  marker: string | null;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Run a read-only SELECT through the store and cap the serialized result.
 *
 * Both caps are hard: `maxRows` never exceeds `QUERY_MAX_ROWS_CEILING` and the
 * text never exceeds `maxChars`. Whichever hits first wins, and the marker
 * states how much was dropped so the caller knows to narrow the query instead
 * of assuming the result is complete.
 */
export function runCappedQuery(
  store: Store,
  sql: string,
  options: CappedQueryOptions = {},
): CappedQueryResult {
  const maxRows = clamp(
    options.maxRows ?? QUERY_MAX_ROWS,
    1,
    QUERY_MAX_ROWS_CEILING,
  );
  const maxChars = clamp(options.maxChars ?? QUERY_MAX_CHARS, 200, 200_000);

  const all = store.rawQuery(sql);
  const totalRows = all.length;

  const kept: unknown[] = [];
  let bodyChars = 2; // "[]"
  let rowsHit = false;
  let charsHit = false;

  for (const row of all) {
    if (kept.length >= maxRows) {
      rowsHit = true;
      break;
    }
    // One comma between elements; measuring the row alone avoids serializing
    // the whole result twice when the cap is hit early.
    const rowChars = JSON.stringify(row).length + (kept.length > 0 ? 1 : 0);
    if (bodyChars + rowChars > maxChars) {
      charsHit = true;
      break;
    }
    kept.push(row);
    bodyChars += rowChars;
  }

  const droppedRows = totalRows - kept.length;
  const truncated = droppedRows > 0;
  if (!truncated) {
    return {
      text: JSON.stringify(kept),
      rows: kept,
      returnedRows: kept.length,
      totalRows,
      truncated: false,
      marker: null,
    };
  }

  const reasons: string[] = [];
  if (rowsHit) reasons.push(`max_rows=${maxRows}`);
  if (charsHit) {
    const fullChars = JSON.stringify(all).length;
    reasons.push(
      `max_chars=${maxChars}, ${fullChars - bodyChars} chars dropped`,
    );
  }
  const marker = `--- TRUNCATED: returned ${kept.length} of ${totalRows} rows (${reasons.join("; ")}) ---`;

  return {
    text: `${JSON.stringify(kept)}\n${marker}`,
    rows: kept,
    returnedRows: kept.length,
    totalRows,
    truncated: true,
    marker,
  };
}
