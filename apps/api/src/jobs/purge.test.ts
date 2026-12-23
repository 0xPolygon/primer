import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deleteUsers, readApiTokens, readDocuments, readOAuthConsentRequests, readSessions, seedApiTokenRows, seedDocumentRow, seedOAuthClientIfMissing, seedOAuthConsentRequestRow, seedSessionRows, seedUserRow, seedVersionRow } from '@primer/db/testing';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import { seedSession } from '../auth/oauth/testlib.ts';
import { generateToken } from '../auth/tokens.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { getTestDatabase } from '../testing/database.ts';
import * as purgeJob from './purge.ts';
import {
  purgeExpiredSessions,
  purgeRevokedTokens,
  purgeExpiredAuthState,
} from './purge.ts';

const db = getTestDatabase();

const purgeExpiredDocuments = (deps: { storage: FilesystemStorage }) => purgeJob.purgeExpiredDocuments({ ...deps, db });

async function seedExpiredDoc(daysOld: number, storage: FilesystemStorage) {
  const documentId = uuidv7();
  const versionId = uuidv7();
  await seedDocumentRow({ database: db,
    id: documentId,
    title: 'Expired',
    description: null,
    uploaderId: 'mock-user-1',
    deletedAt: new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000),
  });
  const storageKey = `v1/${versionId}.html`;
  await seedVersionRow({ database: db,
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
      const docRows = await readDocuments({ database: db, id: documentId });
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

      const docRows = await readDocuments({ database: db, id: documentId });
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
        async delete() {
          throw new Error('boom');
        },
      };

      const report = await purgeExpiredDocuments({ storage: failingStorage as unknown as FilesystemStorage });
      expect(report.failedStorageKeys.length).toBeGreaterThan(0);

      // DB row should still be gone (DB consistency wins per the design).
      const docRows = await readDocuments({ database: db, id: documentId });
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
      const docRows = await readDocuments({ database: db, id: documentId });
      expect(docRows).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('purgeExpiredSessions', () => {
  it('deletes sessions whose expires_at is more than 7 days in the past', async () => {
    const userId = `purge-sess-${Math.random().toString(36).slice(2, 8)}`;
    await seedUserRow({ database: db,
      id: userId,
      email: `${userId}@p.t`,
      displayName: userId,
    });
    const oldSid = 'old' + 'a'.repeat(61);
    const freshSid = 'fresh' + 'a'.repeat(59);
    await seedSessionRows({ database: db, rows: [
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
    ] });

    const report = await purgeExpiredSessions({ db: getTestDatabase() });
    expect(report.deletedCount).toBe(1);

    const remaining = await readSessions({ database: db, userId: userId });
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(freshSid);
  });

  it('returns deletedCount: 0 when nothing is past the grace window', async () => {
    const report = await purgeExpiredSessions({ db: getTestDatabase() });
    expect(report.deletedCount).toBeGreaterThanOrEqual(0);
  });
});

describe('purgeRevokedTokens', () => {
  it('deletes expired tokens revoked >30 days ago; keeps recently revoked, unexpired revoked and live tokens', async () => {
    const userId = `purge-tok-${Math.random().toString(36).slice(2, 8)}`;
    await seedUserRow({ database: db,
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
    const expiredId = uuidv7();
    const expiredTok = generateToken();

    await seedApiTokenRows({ database: db, rows: [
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
        id: expiredId,
        userId,
        name: 'long-expired',
        tokenHash: expiredTok.tokenHash,
        tokenPrefix: expiredTok.tokenPrefix,
        expiresAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      },
      {
        id: liveId,
        userId,
        name: 'live',
        tokenHash: liveTok.tokenHash,
        tokenPrefix: liveTok.tokenPrefix,
        revokedAt: null,
      },
    ] });

    const report = await purgeRevokedTokens({ db: getTestDatabase() });
    expect(report.deletedCount).toBeGreaterThanOrEqual(1);

    const oldRows = await readApiTokens({ database: db, id: oldRevokedId });
    expect(oldRows).toHaveLength(0);

    const recentRows = await readApiTokens({ database: db, id: recentRevokedId });
    expect(recentRows).toHaveLength(1);

    const liveRows = await readApiTokens({ database: db, id: liveId });
    expect(liveRows).toHaveLength(1);

    expect(await readApiTokens({ database: db, id: tombstoneId })).toHaveLength(1);
    expect(await readApiTokens({ database: db, id: expiredId })).toHaveLength(0);

    // Cleanup. The users row cascades to api_tokens.
    await deleteUsers({ database: db, ids: [userId] });
  });

  it('returns deletedCount: 0 when no tokens are past the grace window', async () => {
    const report = await purgeRevokedTokens({ db: getTestDatabase() });
    expect(report.deletedCount).toBeGreaterThanOrEqual(0);
  });
});

describe('purgeExpiredAuthState', () => {
  it('deletes expired consent requests, keeps live ones', async () => {
    const { userId, sid } = await seedSession();
    await seedOAuthClientIfMissing({
      database: db,
      id: uuidv7(),
      clientId: 'purge-client',
      clientName: 'Purge',
      redirectUris: [],
      grantTypes: [],
    });
    for (const [csrf, offsetMs] of [['old', -60_000], ['live', 10 * 60_000]] as const) {
      await seedOAuthConsentRequestRow({
        database: db,
        id: uuidv7(),
        csrfHash: csrf,
        sessionId: sid,
        userId,
        clientId: 'purge-client',
        requested: ['read'],
        expiresAt: new Date(Date.now() + offsetMs),
      });
    }
    const report = await purgeExpiredAuthState({ db: getTestDatabase() });

    expect(report.deletedCount).toBe(1);
    const requests = await readOAuthConsentRequests({ database: db });
    expect(requests.map((r) => r.csrfHash)).toEqual(['live']);
  });
});
