import type { AnyColumn } from 'drizzle-orm';

import { and, count, countDistinct, desc, eq, gt, gte, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { DatabaseInternals } from './internal.ts';

import { rawRows } from './rawRows.ts';
import { comments, documentViews, documents, threads, users, versions } from './schema.ts';

/** A count in the last seven days by the database clock, and overall. */
export interface TotalAndRecent {
  total: number;
  last7d: number;
}

/** A count for one UTC day, the day written YYYY-MM-DD. Days with nothing to
 *  count have no entry. */
export interface DayCount {
  day: string;
  count: number;
}

export interface AdminStatsModule {
  /** Totals and last-seven-day counts. Twelve statements run concurrently,
   *  not one snapshot. Documents and comments count only live rows. */
  countTotals(): Promise<{
    users: TotalAndRecent;
    documents: TotalAndRecent;
    versions: TotalAndRecent;
    threads: TotalAndRecent;
    comments: TotalAndRecent;
    documentViews: TotalAndRecent;
  }>;
  /** Per-day creation counts from `windowStart` on (live documents and
   *  comments, versions, users), distinct active users per day (a live
   *  upload, a live comment or a view), and how many users existed before
   *  the window. Six statements run concurrently. */
  adoptionCounts(params: { windowStart: Date }): Promise<{
    documentsPerDay: DayCount[];
    versionsPerDay: DayCount[];
    commentsPerDay: DayCount[];
    activeUsersPerDay: DayCount[];
    usersPerDay: DayCount[];
    usersBefore: number;
  }>;
  /** The ten live documents with the most distinct viewers, the ten users
   *  with the most live comments since `since` (ties in no set order), and
   *  every live document's view count. Three statements run concurrently. */
  engagementCounts(params: { since: Date }): Promise<{
    topDocuments: { title: string; viewers: number }[];
    topCommenters: { displayName: string; comments: number }[];
    viewersPerDocument: number[];
  }>;
  /** Version bytes stored per day from `windowStart` on and before it (deleted
   *  documents included), threads opened and resolved per day, and open
   *  threads older than 14 days: as of `todayStart`, and as of each day from
   *  `windowStart` to `todayStart`. Six statements run concurrently. */
  operationalCounts(params: { windowStart: Date; todayStart: Date }): Promise<{
    storageBytesPerDay: { day: string; bytes: number }[];
    storageBytesBefore: number;
    threadsOpenedPerDay: DayCount[];
    threadsResolvedPerDay: DayCount[];
    agingCount: number;
    agingPerDay: DayCount[];
  }>;
}

const dayText = z.string();
const bytes = z.number();
const intCount = z.number().int();

/** The UTC day of a timestamp column, as YYYY-MM-DD. */
function utcDay(column: AnyColumn) {
  return sql`to_char(date_trunc('day', ${column} at time zone 'UTC'), 'YYYY-MM-DD')`.mapWith((value) =>
    dayText.parse(value),
  );
}

/** Select fields counting rows per UTC day of `column`; group by `day`. */
function perDay(column: AnyColumn) {
  return { day: utcDay(column), count: count() };
}

const dayCountRow = z.object({ d: dayText, c: intCount });

function toDayCounts(rows: z.output<typeof dayCountRow>[]): DayCount[] {
  return rows.map((r) => ({ day: r.d, count: r.c }));
}

export function createAdminStatsModule({ db }: DatabaseInternals): AdminStatsModule {
  return {
    async countTotals() {
      const since = sql`now() - interval '7 days'`;

      const [
        usersTotal,     usersLast,
        documentsTotal, documentsLast,
        versionsTotal,  versionsLast,
        threadsTotal,   threadsLast,
        commentsTotal,  commentsLast,
        viewsTotal,     viewsLast,
      ] = await Promise.all([
        db.select({ c: count() }).from(users),
        db.select({ c: count() }).from(users).where(gt(users.createdAt, since)),

        db.select({ c: count() }).from(documents).where(isNull(documents.deletedAt)),
        db.select({ c: count() }).from(documents)
          .where(and(isNull(documents.deletedAt), gt(documents.createdAt, since))),

        db.select({ c: count() }).from(versions),
        db.select({ c: count() }).from(versions).where(gt(versions.createdAt, since)),

        db.select({ c: count() }).from(threads),
        db.select({ c: count() }).from(threads).where(gt(threads.createdAt, since)),

        db.select({ c: count() }).from(comments).where(isNull(comments.deletedAt)),
        db.select({ c: count() }).from(comments)
          .where(and(isNull(comments.deletedAt), gt(comments.createdAt, since))),

        db.select({ c: count() }).from(documentViews),
        db.select({ c: count() }).from(documentViews).where(gt(documentViews.viewedAt, since)),
      ]);

      return {
        users:         { total: usersTotal[0].c,     last7d: usersLast[0].c },
        documents:     { total: documentsTotal[0].c, last7d: documentsLast[0].c },
        versions:      { total: versionsTotal[0].c,  last7d: versionsLast[0].c },
        threads:       { total: threadsTotal[0].c,   last7d: threadsLast[0].c },
        comments:      { total: commentsTotal[0].c,  last7d: commentsLast[0].c },
        documentViews: { total: viewsTotal[0].c,     last7d: viewsLast[0].c },
      };
    },

    async adoptionCounts({ windowStart }) {
      const docsDay = perDay(documents.createdAt);
      const versionsDay = perDay(versions.createdAt);
      const commentsDay = perDay(comments.createdAt);
      const usersDay = perDay(users.createdAt);
      const start = windowStart.toISOString();

      const [documentsPerDay, versionsPerDay, commentsPerDay, activeRows, usersPerDay, beforeRows] =
        await Promise.all([
          db.select(docsDay).from(documents)
            .where(and(isNull(documents.deletedAt), gte(documents.createdAt, windowStart)))
            .groupBy(docsDay.day),
          db.select(versionsDay).from(versions)
            .where(gte(versions.createdAt, windowStart))
            .groupBy(versionsDay.day),
          db.select(commentsDay).from(comments)
            .where(and(isNull(comments.deletedAt), gte(comments.createdAt, windowStart)))
            .groupBy(commentsDay.day),
          // UNION ALL of (user_id, day) tuples across activity sources, then
          // count(distinct user_id) per day.
          rawRows({
            db,
            row: dayCountRow,
            query: sql`
              select d, count(distinct user_id)::int as c from (
                select ${documents.uploaderId} as user_id,
                       to_char(date_trunc('day', ${documents.createdAt} at time zone 'UTC'), 'YYYY-MM-DD') as d
                  from ${documents}
                 where ${documents.deletedAt} is null and ${documents.createdAt} >= ${start}
                union all
                select ${comments.authorId} as user_id,
                       to_char(date_trunc('day', ${comments.createdAt} at time zone 'UTC'), 'YYYY-MM-DD') as d
                  from ${comments}
                 where ${comments.deletedAt} is null and ${comments.createdAt} >= ${start}
                union all
                select ${documentViews.userId},
                       to_char(date_trunc('day', ${documentViews.viewedAt} at time zone 'UTC'), 'YYYY-MM-DD') as d
                  from ${documentViews}
                 where ${documentViews.viewedAt} >= ${start}
              ) s
              group by d
            `,
          }),
          db.select(usersDay).from(users)
            .where(gte(users.createdAt, windowStart))
            .groupBy(usersDay.day),
          db.select({ c: count() }).from(users).where(lt(users.createdAt, windowStart)),
        ]);

      return {
        documentsPerDay,
        versionsPerDay,
        commentsPerDay,
        activeUsersPerDay: toDayCounts(activeRows),
        usersPerDay,
        usersBefore: beforeRows[0]?.c ?? 0,
      };
    },

    async engagementCounts({ since }) {
      const viewers = countDistinct(documentViews.userId);
      const commentCount = count();
      // Per-document view counts; the LEFT JOIN gives documents with no view 0.
      const viewsByDocument = db
        .select({ documentId: documentViews.documentId, viewers: sql`count(*)`.as('viewers') })
        .from(documentViews)
        .groupBy(documentViews.documentId)
        .as('v');

      const [topDocuments, topCommenters, perDocument] = await Promise.all([
        db.select({ title: documents.title, viewers })
          .from(documentViews)
          .innerJoin(documents, eq(documents.id, documentViews.documentId))
          .where(isNull(documents.deletedAt))
          .groupBy(documents.id, documents.title)
          .orderBy(desc(viewers))
          .limit(10),
        db.select({ displayName: users.displayName, comments: commentCount })
          .from(comments)
          .innerJoin(users, eq(users.id, comments.authorId))
          .where(and(isNull(comments.deletedAt), gte(comments.createdAt, since)))
          .groupBy(comments.authorId, users.displayName)
          .orderBy(desc(commentCount))
          .limit(10),
        db.select({
          viewers: sql`coalesce(${viewsByDocument.viewers}, 0)::int`.mapWith((value) => intCount.parse(value)),
        })
          .from(documents)
          .leftJoin(viewsByDocument, eq(viewsByDocument.documentId, documents.id))
          .where(isNull(documents.deletedAt)),
      ]);

      return {
        topDocuments,
        topCommenters,
        viewersPerDocument: perDocument.map((r) => r.viewers),
      };
    },

    async operationalCounts({ windowStart, todayStart }) {
      const start = windowStart.toISOString();
      const today = todayStart.toISOString();
      const storageDay = utcDay(versions.createdAt);
      const opensDay = perDay(threads.createdAt);
      const resolvesDay = perDay(threads.resolvedAt);
      // The sum is cast to float8 so the driver returns a number, not numeric text.
      const storedBytes = () =>
        sql`coalesce(sum(${versions.sizeBytes}), 0)::bigint::float8`.mapWith((value) => bytes.parse(value));

      const [storageRows, storageBeforeRows, threadsOpenedPerDay, threadsResolvedPerDay, agingRows, agingSpark] =
        await Promise.all([
          db.select({ day: storageDay, bytes: storedBytes() }).from(versions)
            .where(gte(versions.createdAt, windowStart))
            .groupBy(storageDay),
          db.select({ bytes: storedBytes() }).from(versions)
            .where(lt(versions.createdAt, windowStart)),
          db.select(opensDay).from(threads)
            .where(gte(threads.createdAt, windowStart))
            .groupBy(opensDay.day),
          db.select(resolvesDay).from(threads)
            .where(gte(threads.resolvedAt, windowStart))
            .groupBy(resolvesDay.day),
          db.select({ c: count() }).from(threads)
            .where(and(
              isNull(threads.resolvedAt),
              lt(threads.createdAt, sql`${today}::timestamptz - interval '14 days'`),
            )),
          // For each day d from the window start to today, count threads where
          // created_at < (d - 14 days) AND (resolved_at IS NULL OR resolved_at > d).
          rawRows({
            db,
            row: dayCountRow,
            query: sql`
              with spine as (
                select to_char(d at time zone 'UTC', 'YYYY-MM-DD') as d, d as ts
                  from generate_series(${start}::timestamptz, ${today}::timestamptz, '1 day'::interval) d
              )
              select s.d, count(${threads}.*)::int as c
                from spine s
                left join ${threads}
                  on ${threads.createdAt} < s.ts - interval '14 days'
                 and (${threads.resolvedAt} is null or ${threads.resolvedAt} > s.ts)
               group by s.d
            `,
          }),
        ]);

      return {
        storageBytesPerDay: storageRows,
        storageBytesBefore: storageBeforeRows[0]?.bytes ?? 0,
        threadsOpenedPerDay,
        threadsResolvedPerDay,
        agingCount: agingRows[0]?.c ?? 0,
        agingPerDay: toDayCounts(agingSpark),
      };
    },
  };
}
