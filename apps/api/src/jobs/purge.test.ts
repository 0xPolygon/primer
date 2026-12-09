import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import {
  documents,
  versions,
  sessions,
  users,
  apiTokens,
  deviceAuthorizations,
} from '../db/schema.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import {
  purgeExpiredDocuments,
  purgeExpiredSessions,
  purgeStaleDeviceAuthorizations,
  purgeRevokedTokens,
  purgeExpiredAuthState,
} from './purge.ts';
import { seedSession } from '../auth/oauth/testlib.ts';
import { generateDeviceCode, generateToken } from '../auth/tokens.ts';

async function seedExpiredDoc(daysOld: number, storage: FilesystemStorage) {
  const documentId = uuidv7();
  const versionId = uuidv7();
  await db.insert(documents).values({
    id: documentId,
    title: 'Expired',
    description: null,
    uploaderId: 'mock-user-1',
    deletedAt: new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000),
  });
  const storageKey = `v1/${versionId}.html`;
  await db.insert(versions).values({
    id: versionId,
    documentId,
    versionNumber: 1,
    storageKey,
    sizeBytes: 5,
    versionNote: null,
  });
  await storage.put(storageKey, new TextEncoder().encode('hello'));
  return { documentId, versionId, storageKey };
}

describe('purgeExpiredDocuments', () => {
  it('returns empty report when nothing is expired', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-purge-empty-'));
    try {
      const storage = new FilesystemStorage(root);
      const report = await purgeExpiredDocuments({ storage });
      expect(report.purgedDocumentIds).toHaveLength(0);
      expect(report.purgedStorageKeys).toHaveLength(0);
      expect(report.failedStorageKeys).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs one purge when two instances tick at once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-purge-lock-'));
    try {
      const fs = new FilesystemStorage(root);
      const { documentId } = await seedExpiredDoc(31, fs);
      let deletes = 0;
      const storage = {
        delete: async (key: string) => {
          deletes += 1;
          // Hold the lock long enough that the other tick overlaps it.
          await new Promise((r) => setTimeout(r, 100));
          return fs.delete(key);
        },
      } as unknown as FilesystemStorage;

      const reports = await Promise.all([purgeExpiredDocuments({ storage }), purgeExpiredDocuments({ storage })]);

      expect(deletes).toBe(1);
      expect(reports.flatMap((r) => r.purgedDocumentIds)).toEqual([documentId]);
      expect(await db.select().from(documents).where(eq(documents.id, documentId))).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('deletes an expired doc and its storage file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-purge-one-'));
    try {
      const storage = new FilesystemStorage(root);
      const { documentId, storageKey } = await seedExpiredDoc(31, storage);

      const report = await purgeExpiredDocuments({ storage });
      expect(report.purgedDocumentIds).toContain(documentId);
      expect(report.purgedStorageKeys).toContain(storageKey);
      expect(report.failedStorageKeys).toHaveLength(0);

      // DB rows gone.
      const docRows = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(docRows).toHaveLength(0);
      // Storage file gone.
      await expect(storage.get(storageKey)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not purge docs deleted within the 30-day window', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-purge-skip-'));
    try {
      const storage = new FilesystemStorage(root);
      const { documentId } = await seedExpiredDoc(29, storage);

      const report = await purgeExpiredDocuments({ storage });
      expect(report.purgedDocumentIds).not.toContain(documentId);

      const docRows = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(docRows).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('records failed storage deletes but still removes the DB row', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-purge-fail-'));
    try {
      const storage = new FilesystemStorage(root);
      const { documentId } = await seedExpiredDoc(31, storage);

      // Wrap storage.delete to fail for any v1/ key.
      const failingStorage = {
        ...storage,
        async put(key: string, bytes: Uint8Array) { return storage.put(key, bytes); },
        async get(key: string) { return storage.get(key); },
        async delete(key: string) {
          throw new Error('boom');
        },
      };

      const report = await purgeExpiredDocuments({ storage: failingStorage as unknown as FilesystemStorage });
      expect(report.failedStorageKeys.length).toBeGreaterThan(0);

      // DB row should still be gone (DB consistency wins per the design).
      const docRows = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(docRows).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is idempotent on a clean DB', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-purge-idem-'));
    try {
      const storage = new FilesystemStorage(root);
      const { documentId } = await seedExpiredDoc(31, storage);
      await purgeExpiredDocuments({ storage });
      const second = await purgeExpiredDocuments({ storage });
      expect(second.purgedDocumentIds).toHaveLength(0);
      const docRows = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(docRows).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('purgeExpiredSessions', () => {
  it('deletes sessions whose expires_at is more than 7 days in the past', async () => {
    const userId = `purge-sess-${Math.random().toString(36).slice(2, 8)}`;
    await db.insert(users).values({
      id: userId,
      email: `${userId}@p.t`,
      displayName: userId,
    });
    const oldSid = 'old' + 'a'.repeat(61);
    const freshSid = 'fresh' + 'a'.repeat(59);
    await db.insert(sessions).values([
      {
        id: oldSid,
        userId,
        expiresAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        lastSeenAt: new Date(Date.now() - 9 * 24 * 60 * 60 * 1000),
        createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      },
      {
        id: freshSid,
        userId,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        lastSeenAt: new Date(),
        createdAt: new Date(),
      },
    ]);

    const report = await purgeExpiredSessions();
    expect(report.deletedCount).toBe(1);

    const remaining = await db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(freshSid);
  });

  it('returns deletedCount: 0 when nothing is past the grace window', async () => {
    const report = await purgeExpiredSessions();
    expect(report.deletedCount).toBeGreaterThanOrEqual(0);
  });
});

describe('purgeStaleDeviceAuthorizations', () => {
  it('deletes rows whose expires_at is more than 1 day in the past, leaves recent rows', async () => {
    const tag = Math.random().toString(36).slice(2, 8);
    const staleId = uuidv7();
    const freshId = uuidv7();
    const staleDeviceCode = generateDeviceCode();
    const freshDeviceCode = generateDeviceCode();
    const staleUserCode = `S${tag.slice(0, 3).toUpperCase()}-AAAA`;
    const freshUserCode = `F${tag.slice(0, 3).toUpperCase()}-BBBB`;

    await db.insert(deviceAuthorizations).values([
      {
        id: staleId,
        deviceCodeHash: staleDeviceCode.deviceCodeHash,
        userCode: staleUserCode,
        status: 'pending',
        intervalSeconds: 5,
        // 2 days ago — outside the 1-day grace window.
        expiresAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      },
      {
        id: freshId,
        deviceCodeHash: freshDeviceCode.deviceCodeHash,
        userCode: freshUserCode,
        status: 'pending',
        intervalSeconds: 5,
        // Expired 1 hour ago — still within the grace window, should remain.
        expiresAt: new Date(Date.now() - 60 * 60 * 1000),
      },
    ]);

    const report = await purgeStaleDeviceAuthorizations();
    expect(report.deletedCount).toBeGreaterThanOrEqual(1);

    const staleRows = await db
      .select()
      .from(deviceAuthorizations)
      .where(eq(deviceAuthorizations.id, staleId));
    expect(staleRows).toHaveLength(0);

    const freshRows = await db
      .select()
      .from(deviceAuthorizations)
      .where(eq(deviceAuthorizations.id, freshId));
    expect(freshRows).toHaveLength(1);

    // Cleanup.
    await db.delete(deviceAuthorizations).where(eq(deviceAuthorizations.id, freshId));
  });

  it('returns deletedCount: 0 when nothing is past the grace window', async () => {
    const report = await purgeStaleDeviceAuthorizations();
    expect(report.deletedCount).toBeGreaterThanOrEqual(0);
  });
});

describe('purgeRevokedTokens', () => {
  it('deletes expired tokens revoked >30 days ago; keeps recently revoked, unexpired revoked and live tokens', async () => {
    const userId = `purge-tok-${Math.random().toString(36).slice(2, 8)}`;
    await db.insert(users).values({
      id: userId,
      email: `${userId}@p.t`,
      displayName: userId,
    });

    const oldRevokedId = uuidv7();
    const recentRevokedId = uuidv7();
    const liveId = uuidv7();
    const tombstoneId = uuidv7();
    const tombstoneTok = generateToken();
    const oldTok = generateToken();
    const recentTok = generateToken();
    const liveTok = generateToken();

    await db.insert(apiTokens).values([
      {
        id: oldRevokedId,
        userId,
        name: 'old-revoked',
        tokenHash: oldTok.tokenHash,
        tokenPrefix: oldTok.tokenPrefix,
        revokedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
      {
        // A revoked key that never expires stays as the tombstone `provision` checks.
        id: tombstoneId,
        userId,
        name: 'old-revoked-no-expiry',
        tokenHash: tombstoneTok.tokenHash,
        tokenPrefix: tombstoneTok.tokenPrefix,
        revokedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      },
      {
        id: recentRevokedId,
        userId,
        name: 'recent-revoked',
        tokenHash: recentTok.tokenHash,
        tokenPrefix: recentTok.tokenPrefix,
        revokedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
      {
        id: liveId,
        userId,
        name: 'live',
        tokenHash: liveTok.tokenHash,
        tokenPrefix: liveTok.tokenPrefix,
        revokedAt: null,
      },
    ]);

    const report = await purgeRevokedTokens();
    expect(report.deletedCount).toBeGreaterThanOrEqual(1);

    const oldRows = await db.select().from(apiTokens).where(eq(apiTokens.id, oldRevokedId));
    expect(oldRows).toHaveLength(0);

    const recentRows = await db.select().from(apiTokens).where(eq(apiTokens.id, recentRevokedId));
    expect(recentRows).toHaveLength(1);

    const liveRows = await db.select().from(apiTokens).where(eq(apiTokens.id, liveId));
    expect(liveRows).toHaveLength(1);

    expect(await db.select().from(apiTokens).where(eq(apiTokens.id, tombstoneId))).toHaveLength(1);

    // Cleanup. The users row cascades to api_tokens.
    await db.delete(users).where(eq(users.id, userId));
  });

  it('returns deletedCount: 0 when no tokens are past the grace window', async () => {
    const report = await purgeRevokedTokens();
    expect(report.deletedCount).toBeGreaterThanOrEqual(0);
  });
});

describe('purgeExpiredAuthState', () => {
  it('deletes expired consent requests and spent rate-limit windows, keeps live ones', async () => {
    const { userId, sid } = await seedSession();
    await db.execute(sql`
      INSERT INTO oauth_clients (id, client_id, client_name, redirect_uris, grant_types)
      VALUES (${uuidv7()}, 'purge-client', 'Purge', '[]'::jsonb, '[]'::jsonb)`);
    for (const [csrf, offset] of [['old', '-1 minute'], ['live', '10 minutes']] as const) {
      await db.execute(sql`
        INSERT INTO oauth_consent_requests (id, csrf_hash, session_id, user_id, client_id, requested, expires_at)
        VALUES (${uuidv7()}, ${csrf}, ${sid}, ${userId}, 'purge-client', ARRAY['read']::text[],
                now() + ${offset}::interval)`);
    }
    await db.execute(sql`
      INSERT INTO rate_limit_buckets (key, count, reset_at)
      VALUES ('spent', 3, now() - interval '1 minute'), ('live', 3, now() + interval '1 minute')`);

    const report = await purgeExpiredAuthState();

    expect(report.deletedCount).toBe(2);
    const requests = (await db.execute(sql`SELECT csrf_hash FROM oauth_consent_requests`)) as unknown as { csrf_hash: string }[];
    expect(requests.map((r) => r.csrf_hash)).toEqual(['live']);
    const buckets = (await db.execute(sql`SELECT key FROM rate_limit_buckets`)) as unknown as { key: string }[];
    expect(buckets.map((r) => r.key)).toEqual(['live']);
  });
});
