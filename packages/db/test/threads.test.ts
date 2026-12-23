import { randomUUID } from 'node:crypto';

import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AnchorData, Provenance } from '@polygonlabs/primer-api-types';

import type { Database } from '../src/create.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { comments, documents, threads, users } from '../src/schema.ts';

// The threads reads that decode a computed column, on real rows, and the
// thread write that stores two rows.

let database!: Database;
const run = randomUUID();
const uploaderId = `threads-test-uploader-${run}`;
const starterId = `threads-test-starter-${run}`;
const via: Provenance = { principal: uploaderId, kind: 'session', authId: null, label: null, agent: null };
const uploader = { id: uploaderId, via };
const starter = { id: starterId, via: { ...via, principal: starterId } };
const anchor: AnchorData = { type: 'element-path', path: 'p', innerHash: 'h' };
const documentIds: string[] = [];

async function seedVersion(): Promise<{ documentId: string; versionId: string }> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  documentIds.push(documentId);
  await database.documents.createWithFirstVersion({
    documentId,
    versionId,
    title: 'Doc',
    description: null,
    uploaderId,
    visibility: 'private',
    storageKey: `v1/${versionId}.html`,
    sizeBytes: 1,
    author: uploader,
  });
  return { documentId, versionId };
}

async function seedThread({
  documentId,
  versionId,
  author,
}: {
  documentId: string;
  versionId: string;
  author: { id: string; via: Provenance };
}): Promise<{ threadId: string; commentId: string }> {
  const threadId = randomUUID();
  const commentId = randomUUID();
  const outcome = await database.threads.createThread({
    threadId,
    commentId,
    documentId,
    versionId,
    anchor,
    body: 'Opening',
    mentions: [],
    onlyIfLatest: false,
    author,
  });
  expect(outcome).toBe('ok');
  return { threadId, commentId };
}

// Timestamps are set as PostgreSQL text so they carry microseconds, which a
// Date cannot.
async function setThreadTimes(threadId: string, times: { createdAt: string; resolvedAt?: string }): Promise<void> {
  await internalsOf(database)
    .db.update(threads)
    .set({
      createdAt: sql`${times.createdAt}::timestamptz`,
      ...(times.resolvedAt === undefined ? {} : { resolvedAt: sql`${times.resolvedAt}::timestamptz` }),
    })
    .where(eq(threads.id, threadId));
}

async function setCommentTimes(
  commentId: string,
  times: { createdAt: string; updatedAt?: string; deletedAt?: string },
): Promise<void> {
  await internalsOf(database)
    .db.update(comments)
    .set({
      createdAt: sql`${times.createdAt}::timestamptz`,
      ...(times.updatedAt === undefined ? {} : { updatedAt: sql`${times.updatedAt}::timestamptz` }),
      ...(times.deletedAt === undefined ? {} : { deletedAt: sql`${times.deletedAt}::timestamptz` }),
    })
    .where(eq(comments.id, commentId));
}

/** The text the comment-list ETag hashes, in the API's format
 *  (routes/threads.ts computeVersionEtag). */
async function etagText(versionId: string): Promise<string> {
  const stamp = await database.threads.getVersionCommentStamp({ versionId });
  return `${stamp.maxTs.toISOString()}|${stamp.threadCount}|${stamp.commentCount}`;
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
  for (const [id, name] of [
    [uploaderId, 'Uploader'],
    [starterId, 'Starter'],
  ]) {
    await database.users.upsertFromSignIn({ id, email: `${id}@example.test`, displayName: name, markAsServiceAccount: false });
  }
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(documents).where(inArray(documents.id, documentIds));
  await db.delete(users).where(inArray(users.id, [uploaderId, starterId]));
  await database.close();
});

describe('threads.getVersionCommentStamp', () => {
  // Contract test: every client caches the comment list under an ETag hashed
  // from this text, so a change of the text for the same rows changes every
  // cached ETag at once. Defect caught: the latest-change column decoded
  // differently (rounded instead of cut to milliseconds, shifted in time
  // zone), a change column left out of the latest-change maximum, or the
  // thread count taken over the comment join without DISTINCT.
  it('gives the same ETag text for a known set of rows', async () => {
    const { documentId, versionId } = await seedVersion();
    expect(await etagText(versionId)).toBe('1970-01-01T00:00:00.000Z|0|0');

    const first = await seedThread({ documentId, versionId, author: starter });
    await setThreadTimes(first.threadId, {
      createdAt: '2026-01-02 03:04:05.000001+00',
      resolvedAt: '2026-02-01 00:00:00.5+00',
    });
    await setCommentTimes(first.commentId, {
      createdAt: '2026-01-02 03:04:05.678912+00',
      deletedAt: '2026-03-04 05:06:07.999999+00',
    });
    const replyId = randomUUID();
    await database.comments.addReply({
      commentId: replyId,
      threadId: first.threadId,
      documentId,
      body: 'Reply',
      mentions: [],
      author: uploader,
    });
    await setCommentTimes(replyId, { createdAt: '2026-01-03 00:00:00+00', updatedAt: '2026-03-01 00:00:00.25+00' });
    const second = await seedThread({ documentId, versionId, author: uploader });
    await setThreadTimes(second.threadId, { createdAt: '2026-01-04 09:30:00.123456+05:30' });
    await setCommentTimes(second.commentId, { createdAt: '2026-01-04 04:00:00+00' });

    expect(await etagText(versionId)).toBe('2026-03-04T05:06:07.999Z|2|3');
  });

  // Defect caught: one of the five change columns left out of the
  // latest-change maximum, so a change to only that column leaves every
  // cached comment list's ETag as it was. One row per column; in each, that
  // column alone holds the latest time.
  const earlier = '2020-01-01 00:00:00+00';
  const latest = '2021-06-01 12:00:00.123+00';
  const stampColumns: {
    column: string;
    thread: { createdAt?: string; resolvedAt?: string };
    comment: { createdAt?: string; updatedAt?: string; deletedAt?: string };
  }[] = [
    { column: 'threads.created_at', thread: { createdAt: latest }, comment: {} },
    { column: 'threads.resolved_at', thread: { resolvedAt: latest }, comment: {} },
    { column: 'comments.created_at', thread: {}, comment: { createdAt: latest } },
    { column: 'comments.updated_at', thread: {}, comment: { updatedAt: latest } },
    { column: 'comments.deleted_at', thread: {}, comment: { deletedAt: latest } },
  ];
  it.each(stampColumns)('takes the latest change from $column', async ({ thread, comment }) => {
    const { documentId, versionId } = await seedVersion();
    const seeded = await seedThread({ documentId, versionId, author: starter });
    await setThreadTimes(seeded.threadId, { createdAt: earlier, ...thread });
    await setCommentTimes(seeded.commentId, { createdAt: earlier, ...comment });
    expect(await etagText(versionId)).toBe('2021-06-01T12:00:00.123Z|1|1');
  });
});

describe('threads.findMutationAuthority', () => {
  // Defect caught: the thread starter read from the wrong comment (newest
  // instead of oldest, or the oldest live one, while today a deleted opening
  // comment still names its author), or a thread with no comment decoded as
  // anything but null, which changes who may resolve or reopen a thread.
  it('names the author of the oldest comment, deleted or not, and null when there is none', async () => {
    const { documentId, versionId } = await seedVersion();
    const thread = await seedThread({ documentId, versionId, author: starter });
    const replyId = randomUUID();
    await database.comments.addReply({
      commentId: replyId,
      threadId: thread.threadId,
      documentId,
      body: 'Reply',
      mentions: [],
      author: uploader,
    });
    await setCommentTimes(thread.commentId, { createdAt: '2026-01-01 00:00:00+00', deletedAt: '2026-01-02 00:00:00+00' });
    await setCommentTimes(replyId, { createdAt: '2026-01-01 00:00:01+00' });
    expect(await database.threads.findMutationAuthority({ threadId: thread.threadId })).toEqual({
      uploaderId,
      firstAuthorId: starterId,
    });

    await internalsOf(database).db.delete(comments).where(eq(comments.threadId, thread.threadId));
    expect(await database.threads.findMutationAuthority({ threadId: thread.threadId })).toEqual({
      uploaderId,
      firstAuthorId: null,
    });
  });
});

describe('threads.createThread', () => {
  // Defect caught: the thread stored apart from its opening comment, so a
  // failed post leaves a thread with no comment, which no one but the
  // document owner may then resolve.
  it('stores no thread when its opening comment cannot be stored', async () => {
    const { documentId, versionId } = await seedVersion();
    const existing = await seedThread({ documentId, versionId, author: starter });
    const threadId = randomUUID();
    await expect(
      database.threads.createThread({
        threadId,
        commentId: existing.commentId,
        documentId,
        versionId,
        anchor,
        body: 'Clash',
        mentions: [],
        onlyIfLatest: false,
        author: starter,
      }),
    ).rejects.toThrow();
    expect(await database.threads.findWithComments({ threadId })).toBeNull();
  });
});
