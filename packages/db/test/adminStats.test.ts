import { randomUUID } from 'node:crypto';

import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AnchorData, Provenance } from '@polygonlabs/primer-api-types';

import type { Database } from '../src/create.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { comments, documentViews, documents, threads, users } from '../src/schema.ts';

// The two raw statements in the admin stats module, on real rows. Their days
// lie in 1999, which no other test writes, so the rows other tests write
// cannot change the days checked here.

let database!: Database;
const run = randomUUID();
const userIds = ['a', 'b', 'c'].map((name) => `stats-test-${name}-${run}`);
const [aId, bId, cId] = userIds;
const anchor: AnchorData = { type: 'element-path', path: 'p', innerHash: 'h' };
const documentIds: string[] = [];

function author(id: string): { id: string; via: Provenance } {
  return { id, via: { principal: id, kind: 'session', authId: null, label: null, agent: null } };
}

/** Sets a timestamp as PostgreSQL text, so it may carry an offset. */
function at(text: string) {
  return sql`${text}::timestamptz`;
}

async function seedDocument({ uploaderId, createdAt }: { uploaderId: string; createdAt: string }) {
  const documentId = randomUUID();
  const versionId = randomUUID();
  documentIds.push(documentId);
  await database.documents.createWithFirstVersion({
    documentId,
    versionId,
    title: 'Doc',
    description: null,
    uploaderId,
    visibility: 'org',
    storageKey: `v1/${versionId}.html`,
    sizeBytes: 1,
    author: author(uploaderId),
  });
  await internalsOf(database).db.update(documents).set({ createdAt: at(createdAt) }).where(eq(documents.id, documentId));
  return { documentId, versionId };
}

async function seedThread({
  documentId,
  versionId,
  authorId,
  createdAt,
  resolvedAt,
}: {
  documentId: string;
  versionId: string;
  authorId: string;
  createdAt: string;
  resolvedAt?: string;
}) {
  const threadId = randomUUID();
  const commentId = randomUUID();
  expect(
    await database.threads.createThread({
      threadId,
      commentId,
      documentId,
      versionId,
      anchor,
      body: 'Opening',
      mentions: [],
      onlyIfLatest: false,
      author: author(authorId),
    }),
  ).toBe('ok');
  const { db } = internalsOf(database);
  await db
    .update(threads)
    .set({
      createdAt: at(createdAt),
      ...(resolvedAt === undefined ? {} : { resolvedAt: at(resolvedAt), resolvedBy: authorId }),
    })
    .where(eq(threads.id, threadId));
  await db.update(comments).set({ createdAt: at(createdAt) }).where(eq(comments.id, commentId));
  return { threadId };
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
  for (const id of userIds) {
    await database.users.upsertFromSignIn({ id, email: `${id}@example.test`, displayName: id, markAsServiceAccount: false });
  }
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(documents).where(inArray(documents.id, documentIds));
  await db.delete(users).where(inArray(users.id, userIds));
  await database.close();
});

describe('adminStats.adoptionCounts activeUsersPerDay', () => {
  // Defect caught: the raw statement's columns drifting from what the parse
  // expects, a user counted twice on a day they both uploaded and commented,
  // a deleted document or comment counted as activity, an activity counted
  // on another day than the UTC day of its instant, or the window's start
  // bound moved or bound with a shift.
  it('counts each user once per UTC day across uploads, comments and views', async () => {
    // Before the window: not counted.
    await seedDocument({ uploaderId: aId, createdAt: '1999-05-31 23:59:59.999+00' });
    // A uploads, comments and views on 06-02: one active user that day.
    const doc = await seedDocument({ uploaderId: aId, createdAt: '1999-06-02 10:00:00+00' });
    const { threadId } = await seedThread({ ...doc, authorId: aId, createdAt: '1999-06-02 11:00:00+00' });
    await database.documents.recordView({ userId: aId, documentId: doc.documentId });
    await internalsOf(database)
      .db.update(documentViews)
      .set({ viewedAt: at('1999-06-02 12:00:00+00') })
      .where(eq(documentViews.userId, aId));
    // B's only activity on 06-02 is a deleted comment: not counted. B's view
    // late on 06-02 at UTC-5 is 06-03 in UTC.
    const replyId = randomUUID();
    await database.comments.addReply({
      commentId: replyId,
      threadId,
      documentId: doc.documentId,
      body: 'Reply',
      mentions: [],
      author: author(bId),
    });
    await internalsOf(database)
      .db.update(comments)
      .set({ createdAt: at('1999-06-02 13:00:00+00'), deletedAt: at('1999-06-02 14:00:00+00') })
      .where(eq(comments.id, replyId));
    await database.documents.recordView({ userId: bId, documentId: doc.documentId });
    await internalsOf(database)
      .db.update(documentViews)
      .set({ viewedAt: at('1999-06-02 23:30:00-05') })
      .where(eq(documentViews.userId, bId));
    // C's upload on 06-02 was deleted: not counted.
    // Deleted by setting the column: softDelete records an event, and another
    // test file counts deletion events across the whole table.
    const gone = await seedDocument({ uploaderId: cId, createdAt: '1999-06-02 09:00:00+00' });
    await internalsOf(database)
      .db.update(documents)
      .set({ deletedAt: new Date() })
      .where(eq(documents.id, gone.documentId));

    const { activeUsersPerDay } = await database.adminStats.adoptionCounts({
      windowStart: new Date('1999-06-01T00:00:00.000Z'),
    });
    expect(
      activeUsersPerDay.filter((r) => r.day.startsWith('1999-')).sort((x, y) => x.day.localeCompare(y.day)),
    ).toEqual([
      { day: '1999-06-02', count: 1 },
      { day: '1999-06-03', count: 1 },
    ]);
  });
});

describe('adminStats.operationalCounts agingPerDay', () => {
  // Defect caught: the raw statement's columns drifting from what the parse
  // expects, a spine day missing or written in another time zone, the
  // 14-day age measured from the wrong end, or a thread resolved later in the
  // day not counted as open at that day's start.
  it('counts, for each day, threads open at its start and older than 14 days', async () => {
    const doc = await seedDocument({ uploaderId: aId, createdAt: '1999-01-01 00:00:00+00' });
    await seedThread({ ...doc, authorId: aId, createdAt: '1999-01-10 00:00:00+00' });
    await seedThread({
      ...doc,
      authorId: aId,
      createdAt: '1999-01-10 00:00:00+00',
      resolvedAt: '1999-02-03 12:00:00+00',
    });
    await seedThread({ ...doc, authorId: aId, createdAt: '1999-01-21 12:00:00+00' });

    const { agingPerDay } = await database.adminStats.operationalCounts({
      windowStart: new Date('1999-02-01T00:00:00.000Z'),
      todayStart: new Date('1999-02-05T00:00:00.000Z'),
    });
    expect([...agingPerDay].sort((x, y) => x.day.localeCompare(y.day))).toEqual([
      { day: '1999-02-01', count: 2 },
      { day: '1999-02-02', count: 2 },
      { day: '1999-02-03', count: 2 },
      { day: '1999-02-04', count: 1 },
      { day: '1999-02-05', count: 2 },
    ]);
  });
});
