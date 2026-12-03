export async function checkRateLimit(db, bucketKey, maxCount = 20, windowSec = 60, nowSec = Math.floor(Date.now() / 1000)) {
  const windowStart = Math.floor(nowSec / windowSec) * windowSec;
  try {
    const row = await db.prepare(
      `INSERT INTO rate_limits(key, window_start, count) VALUES(?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
         window_start = excluded.window_start
       RETURNING count`
    ).bind(bucketKey, windowStart).first();
    const count = Number(row?.count || 1);
    if (count > maxCount) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, (windowStart + windowSec) - nowSec),
      };
    }
    return { allowed: true, remaining: Math.max(0, maxCount - count) };
  } catch (err) {
    console.error(JSON.stringify({ event: 'rate_limit_fallback', bucketKey, error: String(err?.message || err) }));
    return { allowed: true, remaining: maxCount, degraded: true };
  }
}
