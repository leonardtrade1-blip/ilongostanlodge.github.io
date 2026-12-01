export async function checkRateLimit(db, bucketKey, maxCount = 20, windowSec = 60, nowSec = Math.floor(Date.now() / 1000)) {
  const windowStart = Math.floor(nowSec / windowSec) * windowSec;
  const existing = await db.prepare('SELECT window_start, count FROM rate_limits WHERE key = ?').bind(bucketKey).first();
  const currentCount = existing && Number(existing.window_start) === windowStart ? Number(existing.count || 0) : 0;
  if (currentCount >= maxCount) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, (windowStart + windowSec) - nowSec),
    };
  }
  await db.prepare(
    `INSERT INTO rate_limits(key, window_start, count) VALUES(?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`
  ).bind(bucketKey, windowStart, currentCount + 1).run();
  return { allowed: true, remaining: maxCount - (currentCount + 1) };
}
