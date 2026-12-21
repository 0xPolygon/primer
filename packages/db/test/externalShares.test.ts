import { randomBytes, randomUUID } from 'node:crypto';

import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Provenance } from '@polygonlabs/primer-api-types';

import type { Database } from '../src/create.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { documents, externalOtps, externalRecipients, externalShares, externalViews, users } from '../src/schema.ts';

// The share reads that decode computed columns (a count and a latest view
// time), on real rows.

let database!: Database;
const run = randomUUID();
const userId = `external-shares-test-${run}`;
const via: Provenance = { principal: userId, kind: 'session', authId: null, label: null, agent: null };
const documentIds: string[] = [];

// Rows are seeded directly, not through the recorded write methods: their
// records would land among the events another test file counts by type.
async function seedShare(): Promise<{ shareId: string; versionId: string }> {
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
    author: { id: userId, via },
  });
  const shareId = randomUUID();
  await internalsOf(database)
    .db.insert(externalShares)
    .values({ id: shareId, documentId, shareToken: randomBytes(32).toString('base64url'), createdBy: userId });
  return { shareId, versionId };
}

// Timestamps are set as PostgreSQL text so they carry microseconds, which a
// Date cannot.
async function seedRecipient({
  shareId,
  email,
  createdAt,
  revoked,
}: {
  shareId: string;
  email: string;
  createdAt: string;
  revoked: boolean;
}): Promise<string> {
  const id = randomUUID();
  await internalsOf(database)
    .db.insert(externalRecipients)
    .values({
      id,
      shareId,
      email,
      addedBy: userId,
      createdAt: sql`${createdAt}::timestamptz`,
      expiresAt: sql`'2099-01-01T00:00:00Z'::timestamptz`,
      revokedAt: revoked ? sql`'2026-03-05T00:00:00Z'::timestamptz` : null,
    });
  return id;
}

async function seedView({
  recipientId,
  versionId,
  viewedAt,
}: {
  recipientId: string;
  versionId: string;
  viewedAt: string;
}): Promise<string> {
  const id = randomUUID();
  await internalsOf(database)
    .db.insert(externalViews)
    .values({ id, recipientId, versionId, viewedAt: sql`${viewedAt}::timestamptz` });
  return id;
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
  await database.users.upsertFromSignIn({ id: userId, email: 'external-shares@example.test', displayName: 'E', markAsServiceAccount: false });
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(documents).where(inArray(documents.id, documentIds));
  await db.delete(users).where(inArray(users.id, [userId]));
  await database.close();
});

describe('externalShares.listRecipientsWithViewStats', () => {
  // Defect caught: the view count not decoded to a number, the latest view
  // time read as anything but the stored instant cut to milliseconds (the ISO
  // text the share screen shows), or a recipient with no views dropped by
  // the join or given a count other than 0 and a time other than null.
  it('counts each recipient\'s views and gives the latest one, oldest recipient first', async () => {
    const { shareId, versionId } = await seedShare();
    const viewed = await seedRecipient({ shareId, email: 'a@example.test', createdAt: '2026-03-01T00:00:00Z', revoked: true });
    const unviewed = await seedRecipient({ shareId, email: 'b@example.test', createdAt: '2026-03-02T00:00:00Z', revoked: false });
    await seedView({ recipientId: viewed, versionId, viewedAt: '2026-03-04T05:06:07.999876Z' });
    await seedView({ recipientId: viewed, versionId, viewedAt: '2026-03-03T00:00:00Z' });

    const rows = await database.externalShares.listRecipientsWithViewStats({ shareId });

    expect(rows.map((r) => ({ id: r.id, viewCount: r.viewCount, lastViewedAt: r.lastViewedAt?.toISOString() ?? null }))).toEqual([
      { id: viewed, viewCount: 2, lastViewedAt: '2026-03-04T05:06:07.999Z' },
      { id: unviewed, viewCount: 0, lastViewedAt: null },
    ]);
  });
});

describe('externalShares.listViews', () => {
  // Defect caught: the total not decoded to a number, counted over the
  // limited page instead of every view, or leaving out a revoked recipient's
  // views; or the page not newest first.
  it('gives the newest views up to the limit and the total of all of them', async () => {
    const { shareId, versionId } = await seedShare();
    const revoked = await seedRecipient({ shareId, email: 'a@example.test', createdAt: '2026-03-01T00:00:00Z', revoked: true });
    const active = await seedRecipient({ shareId, email: 'b@example.test', createdAt: '2026-03-02T00:00:00Z', revoked: false });
    await seedView({ recipientId: revoked, versionId, viewedAt: '2026-03-03T00:00:00Z' });
    const newest = await seedView({ recipientId: active, versionId, viewedAt: '2026-03-04T05:06:07.999876Z' });
    await seedView({ recipientId: active, versionId, viewedAt: '2026-03-02T12:00:00Z' });

    const { views, total } = await database.externalShares.listViews({ shareId, limit: 1 });

    expect(total).toBe(3);
    expect(views.map((v) => ({ id: v.id, email: v.email, versionNumber: v.versionNumber, viewedAt: v.viewedAt.toISOString() }))).toEqual([
      { id: newest, email: 'b@example.test', versionNumber: 1, viewedAt: '2026-03-04T05:06:07.999Z' },
    ]);
  });
});

describe('externalShares.issueOtp', () => {
  // Defect caught: the earlier codes marked consumed and the new one stored in
  // separate transactions, so a failed store leaves the recipient without a
  // usable code.
  it('leaves the earlier code usable when the new one cannot be stored', async () => {
    const { shareId } = await seedShare();
    const recipientId = await seedRecipient({
      shareId,
      email: 'otp@example.test',
      createdAt: '2026-03-01T00:00:00Z',
      revoked: false,
    });
    const codeId = randomUUID();
    const expiresAt = new Date(Date.now() + 600_000);
    await database.externalShares.issueOtp({ id: codeId, recipientId, codeHash: 'first', consumedAt: new Date(), expiresAt });

    // The same id again: the insert fails after the update has marked the earlier code consumed.
    await expect(
      database.externalShares.issueOtp({ id: codeId, recipientId, codeHash: 'second', consumedAt: new Date(), expiresAt }),
    ).rejects.toThrow();

    const rows = await internalsOf(database).db.select().from(externalOtps).where(eq(externalOtps.id, codeId));
    expect(rows.map((r) => [r.codeHash, r.consumedAt])).deep.equal([['first', null]]);
  });
});
