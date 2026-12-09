import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';

/**
 * Counts one attempt against `key` in a fixed window shared by every replica.
 * True while the window holds at most `limit` attempts.
 */
export async function hit(key: string, limit: number, windowSec: number): Promise<boolean> {
  const rows = (await db.execute(sql`
    INSERT INTO rate_limit_buckets (key, count, reset_at)
    VALUES (${key}, 1, now() + make_interval(secs => ${windowSec}))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN rate_limit_buckets.reset_at <= now() THEN 1 ELSE rate_limit_buckets.count + 1 END,
      reset_at = CASE WHEN rate_limit_buckets.reset_at <= now() THEN EXCLUDED.reset_at ELSE rate_limit_buckets.reset_at END
    RETURNING count
  `)) as unknown as { count: number }[];
  return rows[0].count <= limit;
}
