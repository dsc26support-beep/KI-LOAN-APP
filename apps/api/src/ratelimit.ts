import { Db } from "./db";

/**
 * Fixed-window limiter backed by one atomic UPSERT ... RETURNING, so concurrent requests cannot both slip under the
 * limit. Returns true when the request is allowed. Keys should be pre-hashed/namespaced by the caller
 * (e.g. `login:id:<hmac>`), never raw phone numbers or emails.
 */
export async function rateLimitHit(
  db: Db,
  key: string,
  limit: number,
  windowSeconds: number,
  nowMs: number,
): Promise<boolean> {
  const windowStart = Math.floor(nowMs / 1000 / windowSeconds) * windowSeconds;
  const row = await db.first<{ count: number }>(
    "INSERT INTO rate_limits(key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1 RETURNING count",
    [key, windowStart],
  );
  return (row?.count ?? Infinity) <= limit;
}

/** Housekeeping for the scheduled job: drop windows older than `olderThanSeconds`. */
export async function pruneRateLimits(
  db: Db,
  nowMs: number,
  olderThanSeconds = 86_400,
): Promise<number> {
  return (
    await db.run("DELETE FROM rate_limits WHERE window_start < ?", [
      Math.floor(nowMs / 1000) - olderThanSeconds,
    ])
  ).changes;
}
