import { randomBytes, randomUUID } from 'node:crypto';

import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Provenance } from '@polygonlabs/primer-api-types';

import type { Database } from '../src/create.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { documents, externalShares, users } from '../src/schema.ts';

// The documents reads that decode a computed column or depend on a predicate
// no route test varies, and the one document write that stores two rows, on
// real rows.

const DAY_MS = 24 * 60 * 60 * 1000;

let database!: Database;
const run = randomUUID();
const userId = `documents-test-${run}`;
const via: Provenance = { principal: userId, kind: 'session', authId: null, label: null, agent: null };
const author = { id: userId, via };
const documentIds: string[] = [];

async function seedDocument(): Promise<{ documentId: string; versionId: string }> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  documentIds.push(documentId);
  await database.documents.createWithFirstVersion({
    documentId,
    versionId,
    title: 'Doc',
    description: null,
    uploaderId: userId,
    visibility: 'private',
    storageKey: `v1/${versionId}.html`,
    sizeBytes: 1,
    author,
  });
  return { documentId, versionId };
}

// Set directly, not through softDelete: its record would land among the
// events another test file counts by type.
async function markDeleted({ documentId, at }: { documentId: string; at: Date }): Promise<void> {
  await internalsOf(database).db.update(documents).set({ deletedAt: at }).where(eq(documents.id, documentId));
}

async function seedShare({ documentId, revoked }: { documentId: string; revoked: boolean }): Promise<void> {
  await internalsOf(database)
    .db.insert(externalShares)
    .values({
      id: randomUUID(),
      documentId,
      shareToken: randomBytes(32).toString('base64url'),
      createdBy: userId,
      revokedAt: revoked ? new Date() : null,
    });
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
  await database.users.upsertFromSignIn({ id: userId, email: 'documents@example.test', displayName: 'D', markAsServiceAccount: false });
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(documents).where(inArray(documents.id, documentIds));
  await db.delete(users).where(inArray(users.id, [userId]));
  await database.close();
});

describe('externalShares.hasActiveShare', () => {
  // Defect caught: a revoked share counted as active (the revoked_at test
  // dropped), which marks a document externally shared after every share on
  // it was revoked.
  it('counts an unrevoked share and not a revoked one', async () => {
    const revoked = await seedDocument();
    await seedShare({ documentId: revoked.documentId, revoked: true });
    expect(await database.externalShares.hasActiveShare({ documentId: revoked.documentId })).toBe(false);

    const active = await seedDocument();
    await seedShare({ documentId: active.documentId, revoked: false });
    expect(await database.externalShares.hasActiveShare({ documentId: active.documentId })).toBe(true);
  });
});

describe('documents.restore', () => {
  // Defect caught: the share column of the locked read decoded wrongly (a
  // revoked share counted, or false read as true), which refuses a restore
  // that needs no share scope, or lets one through that does.
  it('needs the share scope only for an unrevoked share', async () => {
    const revoked = await seedDocument();
    await seedShare({ documentId: revoked.documentId, revoked: true });
    await markDeleted({ documentId: revoked.documentId, at: new Date() });
    expect(
      await database.documents.restore({ documentId: revoked.documentId, title: 'Doc', mayRestoreShared: false, author }),
    ).toBe('ok');
    expect(await database.documents.findById({ documentId: revoked.documentId })).toHaveProperty('deletedAt', null);

    const active = await seedDocument();
    await seedShare({ documentId: active.documentId, revoked: false });
    const deletedAt = new Date();
    await markDeleted({ documentId: active.documentId, at: deletedAt });
    expect(
      await database.documents.restore({ documentId: active.documentId, title: 'Doc', mayRestoreShared: false, author }),
    ).toBe('needs_share_external');
    expect(await database.documents.findById({ documentId: active.documentId })).toHaveProperty('deletedAt', deletedAt);
  });

  // Defect caught: the locked deleted_at read as anything but the instant
  // stored (a time zone shift, lost milliseconds), or the window compared the
  // wrong way, which moves the 30-day restore boundary. The method reads the
  // app clock at the comparison, so the test sets that clock.
  it('restores up to exactly 30 days after the deletion and not a millisecond later', async () => {
    const at = new Date('2026-01-01T00:00:00.123Z');
    const late = await seedDocument();
    await markDeleted({ documentId: late.documentId, at });
    const onTime = await seedDocument();
    await markDeleted({ documentId: onTime.documentId, at });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(at.getTime() + 30 * DAY_MS + 1);
      expect(
        await database.documents.restore({ documentId: late.documentId, title: 'Doc', mayRestoreShared: true, author }),
      ).toBe('expired');
      expect(await database.documents.findById({ documentId: late.documentId })).toHaveProperty('deletedAt', at);

      vi.setSystemTime(at.getTime() + 30 * DAY_MS);
      expect(
        await database.documents.restore({ documentId: onTime.documentId, title: 'Doc', mayRestoreShared: true, author }),
      ).toBe('ok');
      expect(await database.documents.findById({ documentId: onTime.documentId })).toHaveProperty('deletedAt', null);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('documents.createWithFirstVersion', () => {
  // Defect caught: the document stored apart from its first version, so a
  // failed upload leaves a document with no version, which every read of it
  // then answers 404 or fails on.
  it('stores no document when its version cannot be stored', async () => {
    const { versionId } = await seedDocument();
    const documentId = randomUUID();
    documentIds.push(documentId);
    await expect(
      database.documents.createWithFirstVersion({
        documentId,
        versionId,
        title: 'Clash',
        description: null,
        uploaderId: userId,
        visibility: 'private',
        storageKey: 'v1/clash.html',
        sizeBytes: 1,
        author,
      }),
    ).rejects.toThrow();
    expect(await database.documents.findById({ documentId })).toBeNull();
  });
});
