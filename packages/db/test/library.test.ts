import { randomUUID } from 'node:crypto';

import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AnchorData, Provenance } from '@polygonlabs/primer-api-types';

import type { Database } from '../src/create.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { comments, documents, threads, users } from '../src/schema.ts';

// The library page's document list, the one raw statement in the library
// module, on real rows.

let database!: Database;
const run = randomUUID();
const ownerId = `library-test-owner-${run}`;
const otherId = `library-test-other-${run}`;
const via: Provenance = { principal: ownerId, kind: 'session', authId: null, label: null, agent: null };
const owner = { id: ownerId, via };
const other = { id: otherId, via: { ...via, principal: otherId } };
const anchor: AnchorData = { type: 'element-path', path: 'p', innerHash: 'h' };
const documentIds: string[] = [];

async function seedDocument({
  uploader,
  visibility,
  createdAt,
}: {
  uploader: { id: string; via: Provenance };
  visibility: 'org' | 'private';
  createdAt: string;
}): Promise<{ documentId: string; versionId: string }> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  documentIds.push(documentId);
  await database.documents.createWithFirstVersion({
    documentId,
    versionId,
    title: `Doc ${documentIds.length}`,
    description: null,
    uploaderId: uploader.id,
    visibility,
    storageKey: `v1/${versionId}.html`,
    sizeBytes: 1,
    author: uploader,
  });
  // Set as PostgreSQL text so it carries microseconds, which a Date cannot.
  await internalsOf(database)
    .db.update(documents)
    .set({ createdAt: sql`${createdAt}::timestamptz` })
    .where(eq(documents.id, documentId));
  return { documentId, versionId };
}

async function seedThread({
  documentId,
  versionId,
  createdAt,
}: {
  documentId: string;
  versionId: string;
  createdAt: string;
}): Promise<{ threadId: string; commentId: string }> {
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
      author: owner,
    }),
  ).toBe('ok');
  await internalsOf(database)
    .db.update(threads)
    .set({ createdAt: sql`${createdAt}::timestamptz` })
    .where(eq(threads.id, threadId));
  await setCommentTimes(commentId, { createdAt });
  return { threadId, commentId };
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

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
  for (const [id, name] of [
    [ownerId, 'Owner'],
    [otherId, 'Other'],
  ]) {
    await database.users.upsertFromSignIn({ id, email: `${id}@example.test`, displayName: name, markAsServiceAccount: false });
  }
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(documents).where(inArray(documents.id, documentIds));
  await db.delete(users).where(inArray(users.id, [ownerId, otherId]));
  await database.close();
});

describe('library.listDocuments', () => {
  // Defect caught: the raw statement's columns drifting from what the parse
  // expects (a renamed column or alias fails the parse), a thread count taken
  // over the thread-by-comment join without DISTINCT, an activity time left
  // out of the latest-activity maximum or decoded with a shift or rounding,
  // ownership decided in the wrong order, the folder read for another user,
  // or a document outside the user's library listed.
  it('lists the library with counts, latest activity, ownership and folder', async () => {
    // Uploaded by the user: two threads, one resolved, three comments; the
    // latest activity is a reply's deletion.
    const mine = await seedDocument({ uploader: owner, visibility: 'org', createdAt: '2001-03-01 10:00:00.123456+00' });
    const resolved = await seedThread({ ...mine, createdAt: '2001-03-02 00:00:00+00' });
    const replyId = randomUUID();
    await database.comments.addReply({
      commentId: replyId,
      threadId: resolved.threadId,
      documentId: mine.documentId,
      body: 'Reply',
      mentions: [],
      author: owner,
    });
    await setCommentTimes(replyId, {
      createdAt: '2001-03-03 00:00:00+00',
      updatedAt: '2001-03-04 00:00:00+00',
      deletedAt: '2001-03-06 07:08:09.987654+00',
    });
    // Resolved after the reply, which would reopen it.
    await internalsOf(database)
      .db.update(threads)
      .set({ resolvedAt: sql`${'2001-03-05 12:00:00.5+00'}::timestamptz`, resolvedBy: ownerId })
      .where(eq(threads.id, resolved.threadId));
    await seedThread({ ...mine, createdAt: '2001-03-02 01:00:00+00' });
    const folderId = randomUUID();
    expect(await database.folders.create({ id: folderId, userId: ownerId, name: `Folder ${run}` })).toBe('ok');
    await database.folders.setDocumentFolder({ userId: ownerId, documentId: mine.documentId, folderId });

    // Another user's private document the user collaborates on.
    const shared = await seedDocument({ uploader: other, visibility: 'private', createdAt: '2001-02-01 00:00:00+00' });
    expect(
      await database.collaborators.add({
        id: randomUUID(),
        documentId: shared.documentId,
        userId: ownerId,
        role: 'commenter',
        grantedBy: otherId,
        createdAt: new Date(),
        person: { id: ownerId, email: `${ownerId}@example.test`, displayName: 'Owner' },
        author: other,
      }),
    ).toBe('ok');

    // Another user's org document the user opened, filed by that other user.
    const opened = await seedDocument({ uploader: other, visibility: 'org', createdAt: '2001-02-15 00:00:00+00' });
    await database.documents.recordView({ userId: ownerId, documentId: opened.documentId });
    const otherFolderId = randomUUID();
    expect(await database.folders.create({ id: otherFolderId, userId: otherId, name: `Folder ${run}` })).toBe('ok');
    await database.folders.setDocumentFolder({ userId: otherId, documentId: opened.documentId, folderId: otherFolderId });

    // Not in the library: an org document never opened, and the user's own
    // deleted document.
    await seedDocument({ uploader: other, visibility: 'org', createdAt: '2001-01-01 00:00:00+00' });
    // Deleted by setting the column: softDelete records an event, and another
    // test file counts deletion events across the whole table.
    const deleted = await seedDocument({ uploader: owner, visibility: 'org', createdAt: '2001-01-01 00:00:00+00' });
    await internalsOf(database)
      .db.update(documents)
      .set({ deletedAt: new Date() })
      .where(eq(documents.id, deleted.documentId));

    const entry = {
      description: null,
      threadCount: 0,
      activeThreadCount: 0,
      folderId: null,
    };
    expect(await database.library.listDocuments({ userId: ownerId })).toEqual([
      {
        ...entry,
        id: mine.documentId,
        title: 'Doc 1',
        uploaderId: ownerId,
        uploaderDisplayName: 'Owner',
        visibility: 'org',
        ownership: 'mine',
        threadCount: 2,
        activeThreadCount: 1,
        lastActivityAt: new Date('2001-03-06T07:08:09.987Z'),
        createdAt: new Date('2001-03-01T10:00:00.123Z'),
        folderId,
      },
      {
        ...entry,
        id: opened.documentId,
        title: 'Doc 3',
        uploaderId: otherId,
        uploaderDisplayName: 'Other',
        visibility: 'org',
        ownership: 'org',
        lastActivityAt: new Date('2001-02-15T00:00:00.000Z'),
        createdAt: new Date('2001-02-15T00:00:00.000Z'),
      },
      {
        ...entry,
        id: shared.documentId,
        title: 'Doc 2',
        uploaderId: otherId,
        uploaderDisplayName: 'Other',
        visibility: 'private',
        ownership: 'collaborator',
        lastActivityAt: new Date('2001-02-01T00:00:00.000Z'),
        createdAt: new Date('2001-02-01T00:00:00.000Z'),
      },
    ]);
  });
});

describe('library.listRecentlyDeleted', () => {
  // Defect caught: deleted_at returned as the driver's text instead of the
  // instant it names, so the route's ISO output breaks or the instant shifts.
  it('returns deletedAt as a Date holding the deletion instant', async () => {
    const { documentId } = await seedDocument({ uploader: owner, visibility: 'org', createdAt: '2026-03-01T00:00:00Z' });
    const deletedAt = new Date(Date.now() - 3_600_000);
    await internalsOf(database).db.update(documents).set({ deletedAt }).where(eq(documents.id, documentId));

    const rows = await database.library.listRecentlyDeleted({ userId: ownerId });

    expect(rows.filter((r) => r.id === documentId).map((r) => r.deletedAt.getTime())).deep.equal([deletedAt.getTime()]);
  });
});
