import type { Database } from '@primer/db';

import type {
  AdminStatsBucket,
  AdminAdoptionBlock,
  AdminEngagementBlock,
  AdminOperationalBlock,
  ThreadFlowPoint,
  HistogramBucket,
  DailyPoint,
  DailyStackPoint,
} from '@polygonlabs/primer-api-types';

type AdminStats = Database['adminStats'];

export interface AdminTotals {
  users: AdminStatsBucket;
  documents: AdminStatsBucket;
  versions: AdminStatsBucket;
  threads: AdminStatsBucket;
  comments: AdminStatsBucket;
  documentViews: AdminStatsBucket;
}

export async function buildTotals(adminStats: AdminStats): Promise<AdminTotals> {
  return adminStats.countTotals();
}

const MS_PER_DAY = 86_400_000;

export function utcDateString(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Build an ascending list of UTC YYYY-MM-DD strings ending at `endDate`.
 * `days` is inclusive: buildDateSpine(today, 30) returns 30 strings, the
 * last of which is today's UTC date.
 */
export function buildDateSpine(endDate: Date, days: number): string[] {
  const endUtcMidnight = Date.UTC(
    endDate.getUTCFullYear(),
    endDate.getUTCMonth(),
    endDate.getUTCDate(),
  );
  const result: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    result.push(utcDateString(new Date(endUtcMidnight - i * MS_PER_DAY)));
  }
  return result;
}

/**
 * Left-join a date spine against a count map, zero-filling missing days.
 */
export function leftJoinDailyCounts(
  spine: string[],
  counts: Map<string, number>,
): DailyPoint[] {
  return spine.map((date) => ({ date, value: counts.get(date) ?? 0 }));
}

const RANGE_DAYS = 30;

/**
 * Start-of-window timestamp matching spine[0] midnight UTC.
 */
function windowStart(endDate: Date, days: number): Date {
  const ms = Date.UTC(
    endDate.getUTCFullYear(),
    endDate.getUTCMonth(),
    endDate.getUTCDate(),
  ) - (days - 1) * MS_PER_DAY;
  return new Date(ms);
}

export async function buildAdoption(adminStats: AdminStats): Promise<AdminAdoptionBlock> {
  const now = new Date();
  const start = windowStart(now, RANGE_DAYS);
  const spine = buildDateSpine(now, RANGE_DAYS);

  const counts = await adminStats.adoptionCounts({ windowStart: start });

  const docMap = new Map(counts.documentsPerDay.map((r) => [r.day, r.count]));
  const verMap = new Map(counts.versionsPerDay.map((r) => [r.day, r.count]));
  const comMap = new Map(counts.commentsPerDay.map((r) => [r.day, r.count]));
  const actMap = new Map(counts.activeUsersPerDay.map((r) => [r.day, r.count]));
  const userMap = new Map(counts.usersPerDay.map((r) => [r.day, r.count]));
  const seed = counts.usersBefore;

  const createdPerDay: DailyStackPoint[] = spine.map((date) => ({
    date,
    documents: docMap.get(date) ?? 0,
    versions: verMap.get(date) ?? 0,
    comments: comMap.get(date) ?? 0,
  }));

  const activeUsersPerDay = leftJoinDailyCounts(spine, actMap);

  let running = seed;
  const cumulativeUsers: DailyPoint[] = spine.map((date) => {
    running += userMap.get(date) ?? 0;
    return { date, value: running };
  });

  return { createdPerDay, activeUsersPerDay, cumulativeUsers };
}

const HISTOGRAM_EDGES: { bucket: string; min: number; max: number }[] = [
  { bucket: '0',     min: 0,  max: 0   },
  { bucket: '1-2',   min: 1,  max: 2   },
  { bucket: '3-5',   min: 3,  max: 5   },
  { bucket: '6-10',  min: 6,  max: 10  },
  { bucket: '11-25', min: 11, max: 25  },
  { bucket: '26+',   min: 26, max: Infinity },
];

function bucketFor(n: number): string {
  for (const e of HISTOGRAM_EDGES) {
    if (n >= e.min && n <= e.max) return e.bucket;
  }
  return '26+';
}

export async function buildEngagement(adminStats: AdminStats): Promise<AdminEngagementBlock> {
  const since30d = windowStart(new Date(), RANGE_DAYS);

  const { topDocuments: topDocs, topCommenters, viewersPerDocument: perDoc } =
    await adminStats.engagementCounts({ since: since30d });

  const histogramCounts = new Map<string, number>(
    HISTOGRAM_EDGES.map((e) => [e.bucket, 0]),
  );
  for (const viewers of perDoc) {
    const b = bucketFor(viewers);
    histogramCounts.set(b, (histogramCounts.get(b) ?? 0) + 1);
  }
  const viewersPerDocHistogram: HistogramBucket[] = HISTOGRAM_EDGES.map((e) => ({
    bucket: e.bucket,
    count: histogramCounts.get(e.bucket) ?? 0,
  }));

  return {
    topDocumentsByViewers: topDocs.map((r) => ({
      title: r.title,
      viewers: r.viewers,
    })),
    topCommenters: topCommenters.map((r) => ({
      displayName: r.displayName,
      comments: r.comments,
    })),
    viewersPerDocHistogram,
  };
}

export async function buildOperational(adminStats: AdminStats): Promise<AdminOperationalBlock> {
  // Snap "now" to today's midnight UTC so the scalar count and sparkline last
  // point share the same reference timestamp (the boundary between "today" and
  // the future for aging-thread classification).
  const rawNow = new Date();
  const now = new Date(Date.UTC(
    rawNow.getUTCFullYear(),
    rawNow.getUTCMonth(),
    rawNow.getUTCDate(),
  ));
  const start = windowStart(now, RANGE_DAYS);
  const spine = buildDateSpine(now, RANGE_DAYS);

  // O1 sums all version bytes regardless of document soft-delete state — the
  // blobs still occupy storage until the soft-delete is hard-purged, so the
  // chart reflects actual storage footprint, not "live" content size.
  // O3 counts open threads older than 14 days: today, and for each spine day.
  const counts = await adminStats.operationalCounts({ windowStart: start, todayStart: now });

  const stoMap = new Map(counts.storageBytesPerDay.map((r) => [r.day, r.bytes]));
  const seed = counts.storageBytesBefore;
  let running = seed;
  const storageBytesPerDay: DailyPoint[] = spine.map((date) => {
    running += stoMap.get(date) ?? 0;
    return { date, value: running };
  });

  const openMap = new Map(counts.threadsOpenedPerDay.map((r) => [r.day, r.count]));
  const resMap = new Map(counts.threadsResolvedPerDay.map((r) => [r.day, r.count]));
  const threadsOpenedVsResolved: ThreadFlowPoint[] = spine.map((date) => ({
    date,
    opened: openMap.get(date) ?? 0,
    resolved: resMap.get(date) ?? 0,
  }));

  const sparkMap = new Map(counts.agingPerDay.map((r) => [r.day, r.count]));
  const sparkline = leftJoinDailyCounts(spine, sparkMap);

  return {
    storageBytesPerDay,
    threadsOpenedVsResolved,
    openThreadsAgingOver14d: {
      count: counts.agingCount,
      sparkline,
    },
  };
}
