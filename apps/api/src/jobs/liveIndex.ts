import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db, sql as pg } from '../db/client.ts';
import { documents, liveIndexCursor } from '../db/schema.ts';
import { logger } from '../logger.ts';
import { HubUnavailableError, hubConfigured, listUpdatedDocs } from '../live/hub-client.ts';
import { LiveLimitError } from '../live/limits.ts';
import { reindexLiveDoc } from '../live/search.ts';

// People type into live documents over y/hub's socket, which Primer never
// sees. This job follows y/hub's updated-documents feed and re-indexes each
// changed document's text for search. One replica runs it at a time (advisory
// lock); the feed cursor is kept in Postgres, so a restart resumes.

/** Arbitrary fixed bigint, next to the purge's. */
export const LIVE_INDEX_LOCK_KEY = 7_412_002;

/** Pages read per run, so one run stays short. */
const MAX_PAGES = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LiveIndexReport = { indexed: number; failed: number };

/** Re-indexes the live documents changed since the stored cursor. */
export async function indexUpdatedLiveDocs(): Promise<LiveIndexReport> {
  const report: LiveIndexReport = { indexed: 0, failed: 0 };
  const lockConn = await pg.reserve();
  try {
    const [row] = await lockConn`SELECT pg_try_advisory_lock(${LIVE_INDEX_LOCK_KEY}::bigint) AS locked`;
    if (!row?.locked) return report;
    try {
      const [stored] = await db.select({ cursor: liveIndexCursor.cursor }).from(liveIndexCursor).where(eq(liveIndexCursor.id, 1));
      let since = stored?.cursor ?? 0;
      pages: for (let page = 0; page < MAX_PAGES; page++) {
        const { documentIds, cursor } = await listUpdatedDocs(since);
        const ids = documentIds.filter((id) => UUID.test(id));
        const live =
          ids.length === 0
            ? []
            : await db
                .select({ id: documents.id })
                .from(documents)
                .where(and(inArray(documents.id, ids), eq(documents.mode, 'live'), isNull(documents.deletedAt)));
        for (const { id } of live) {
          try {
            await reindexLiveDoc(id);
            report.indexed += 1;
          } catch (err) {
            report.failed += 1;
            logger.warn({ err, documentId: id }, 'live index: reindex failed');
            // y/hub unavailable or busy transform slots: retry this page on the
            // next run. Any other failure is this document's own, so it is
            // skipped (re-indexed on its next change) rather than holding up
            // everyone else's.
            if (err instanceof HubUnavailableError || (err instanceof LiveLimitError && err.retryable)) break pages;
          }
        }
        await db
          .insert(liveIndexCursor)
          .values({ id: 1, cursor })
          .onConflictDoUpdate({ target: liveIndexCursor.id, set: { cursor } });
        if (cursor === since) break;
        since = cursor;
      }
    } finally {
      await lockConn`SELECT pg_advisory_unlock(${LIVE_INDEX_LOCK_KEY}::bigint)`;
    }
  } finally {
    lockConn.release();
  }
  return report;
}

/** Runs the job every `intervalMs` (default 30 s) while y/hub is configured. */
export function startLiveIndexInterval(intervalMs = 30_000): () => Promise<void> {
  if (!hubConfigured()) return async () => {};
  let inFlight: Promise<void> | null = null;
  const tick = () => {
    if (inFlight) return;
    inFlight = indexUpdatedLiveDocs()
      .then((r) => {
        if (r.indexed > 0 || r.failed > 0) logger.info(r, 'live index: run complete');
      })
      .catch((err) => logger.error({ err }, 'live index: run failed'))
      .finally(() => {
        inFlight = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  return async () => {
    clearInterval(timer);
    if (inFlight) await inFlight;
  };
}
