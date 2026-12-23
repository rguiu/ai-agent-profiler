const DAY_MS = 24 * 60 * 60 * 1000;

/** Parse `7d` / `2w` into milliseconds. Returns null for anything else. */
export function parseDuration(arg: string): number | null {
  const m = arg.match(/^(\d+)\s*(d|day|days|w|week|weeks)$/i);
  if (!m) return null;
  const n = parseInt(m[1]!, 10);
  const unit = m[2]!.toLowerCase();
  if (unit === "w" || unit === "week" || unit === "weeks")
    return n * 7 * DAY_MS;
  return n * DAY_MS;
}
