import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import type { MentionableUsersResponse, UserSearchResponse } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { mockResolver, mockMultiResolver } from '../auth/resolver.ts';
import { db } from '../db/client.ts';
import { documentCollaborators, users } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { asUser } from '../test/harness.ts';
import { uploadFixture } from './upload.testlib.ts';

async function withApp<T>(
  fn: (app: ReturnType<typeof createApp>) => Promise<T>,
  useMulti = false,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-users-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: useMulti ? mockMultiResolver : mockResolver,
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withMultiUserApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-users-typeahead-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: mockMultiResolver,
    }));
    // mock-user-1 is preserved by testing/setup.ts with canonical name "Mock User".
    // Skip it here; seed the others fresh (setup truncates non-mock users).
    await db
      .insert(users)
      .values([
        { id: 'mock-user-2', email: 'two@p.t', displayName: 'Bob Two' },
        { id: 'mock-user-3', email: 'three@p.t', displayName: 'Charlie Three' },
        { id: 'mock-user-4', email: 'four@p.t', displayName: 'Bobby Four' },
      ])
      .onConflictDoNothing();
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}


/** Two service accounts, as admins create them (see routes/serviceAccounts.ts). */
const SERVICE_ACCOUNT_ROWS = [
  {
    id: 'service-claude',
    email: 'claude-service@polygon.technology',
    displayName: 'Claude',
    isServiceAccount: true,
  },
  {
    id: 'service-glean',
    email: 'service-glean@service-accounts.invalid',
    displayName: 'Glean',
    isServiceAccount: true,
  },
];

describe('GET /api/users/mentionable', () => {
  it('returns all users except the caller', async () => {
    await withApp(async (app) => {
      await db
        .insert(users)
        .values([
          { id: 'mock-user-1', email: 'one@p.t', displayName: 'User One' },
          { id: 'mock-user-2', email: 'two@p.t', displayName: 'User Two' },
        ])
        .onConflictDoNothing();
      const res = await app.request('/api/users/mentionable');
      expect(res.status).toBe(200);
      const body = (await res.json()) as MentionableUsersResponse;
      const ids = body.users.map((u) => u.id).sort();
      expect(ids).toContain('mock-user-2');
      expect(ids).not.toContain('mock-user-1'); // caller is mock-user-1 (mockResolver)
    });
  });

  it('returns each user with id, displayName, email', async () => {
    await withApp(async (app) => {
      await db
        .insert(users)
        .values([
          { id: 'mock-user-1', email: 'one@p.t', displayName: 'User One' },
          { id: 'mock-user-2', email: 'two@p.t', displayName: 'User Two' },
        ])
        .onConflictDoNothing();
      const res = await app.request('/api/users/mentionable');
      const body = (await res.json()) as MentionableUsersResponse;
      const u = body.users.find((x) => x.id === 'mock-user-2');
      expect(u).toEqual({ id: 'mock-user-2', displayName: 'User Two', email: 'two@p.t' });
    });
  });

  it('excludes every service account', async () => {
    await withApp(async (app) => {
      await db
        .insert(users)
        .values([
          { id: 'mock-user-2', email: 'two@p.t', displayName: 'User Two' },
          ...SERVICE_ACCOUNT_ROWS,
        ])
        .onConflictDoNothing();
      const res = await app.request('/api/users/mentionable');
      const body = (await res.json()) as MentionableUsersResponse;
      const ids = body.users.map((u) => u.id);
      expect(ids).toContain('mock-user-2');
      expect(ids).not.toContain('service-claude');
      expect(ids).not.toContain('service-glean');
    });
  });

  it('reflects X-Mock-User-Id (caller filter follows the header)', async () => {
    await withApp(async (app) => {
      await db
        .insert(users)
        .values([
          { id: 'mock-user-1', email: 'one@p.t', displayName: 'User One' },
          { id: 'mock-user-2', email: 'two@p.t', displayName: 'User Two' },
        ])
        .onConflictDoNothing();
      const res = await app.request('/api/users/mentionable', {
        headers: { 'x-mock-user-id': 'mock-user-2' },
      });
      const body = (await res.json()) as MentionableUsersResponse;
      const ids = body.users.map((u) => u.id);
      expect(ids).not.toContain('mock-user-2');
      expect(ids).toContain('mock-user-1');
    }, true);
  });
});

describe('GET /api/users (typeahead)', () => {
  it('returns matches by display-name prefix (case-insensitive)', async () => {
    await withMultiUserApp(async (app) => {
      const res = await app.request('/api/users?q=Bob', { headers: asUser('mock-user-3') });
      expect(res.status).toBe(200);
      const body = (await res.json()) as UserSearchResponse;
      const names = body.users.map((u) => u.displayName).sort();
      expect(names).toEqual(['Bob Two', 'Bobby Four']);
    });
  });

  it('returns empty result when q is empty', async () => {
    await withMultiUserApp(async (app) => {
      const res = await app.request('/api/users?q=', { headers: asUser('mock-user-3') });
      expect(res.status).toBe(200);
      expect(((await res.json()) as UserSearchResponse).users).toEqual([]);
    });
  });

  it('excludes owner and existing collaborators when docId is provided', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app); // owned by mock-user-1 (Alice Owner)
      // Add mock-user-2 (Bob Two) as an existing collaborator.
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'editor',
        grantedBy: 'mock-user-1',
      });
      // Query for "Bob" or "Alice" — owner + existing collab should be filtered out.
      const res = await app.request(
        `/api/users?q=Bo&docId=${upload.documentId}`,
        { headers: asUser('mock-user-1') },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as UserSearchResponse;
      const names = body.users.map((u) => u.displayName);
      expect(names).toEqual(['Bobby Four']); // Bob Two excluded (existing), only Bobby remains.
    });
  });

  it('excludes every service account from search results', async () => {
    await withMultiUserApp(async (app) => {
      await db
        .insert(users)
        .values([
          ...SERVICE_ACCOUNT_ROWS,
          { id: 'human-clara', email: 'clara@p.t', displayName: 'Clara' },
        ])
        .onConflictDoNothing();
      const cla = await app.request('/api/users?q=Cla', { headers: asUser('mock-user-1') });
      expect(cla.status).toBe(200);
      const claBody = (await cla.json()) as UserSearchResponse;
      // A person whose name shares the prefix still shows up.
      expect(claBody.users.map((u) => u.id)).toEqual(['human-clara']);

      const gle = await app.request('/api/users?q=Gle', { headers: asUser('mock-user-1') });
      expect(((await gle.json()) as UserSearchResponse).users).toEqual([]);
    });
  });

  it('caps result at 20 rows', async () => {
    await withMultiUserApp(async (app) => {
      // Seed 25 users whose displayName starts with "Zed".
      const inserts = Array.from({ length: 25 }, (_, i) => ({
        id: `zed-user-${i}`,
        email: `zed-${i}@p.t`,
        displayName: `Zed User ${String(i).padStart(2, '0')}`,
      }));
      await db.insert(users).values(inserts).onConflictDoNothing();
      const res = await app.request('/api/users?q=Zed', { headers: asUser('mock-user-1') });
      expect(res.status).toBe(200);
      const body = (await res.json()) as UserSearchResponse;
      expect(body.users).toHaveLength(20);
    });
  });

  it('missing docId still returns matches (owner-only filter is optional)', async () => {
    // With no docId, only the caller is excluded — nothing else. Query "Mock"
    // matches the canonical mock-user-1 seed ("Mock User"), which is not the
    // caller here (mock-user-3), so it should surface.
    await withMultiUserApp(async (app) => {
      const res = await app.request('/api/users?q=Mock', { headers: asUser('mock-user-3') });
      expect(res.status).toBe(200);
      const body = (await res.json()) as UserSearchResponse;
      expect(body.users.map((u) => u.displayName)).toEqual(['Mock User']);
    });
  });
});

describe('GET /api/users/lookup — email query', () => {
  it('refuses an absent, empty or blank email with 400 and the same body', async () => {
    await withApp(async (app) => {
      for (const query of ['', '?email=', '?email=%20%20%20']) {
        const res = await app.request(`/api/users/lookup${query}`, { headers: asUser('mock-user-1') });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'bad_request', message: 'email query param is required' });
      }
    });
  });

  it('trims the email before matching', async () => {
    await withMultiUserApp(async (app) => {
      const res = await app.request('/api/users/lookup?email=%20TWO%40p.t%20', { headers: asUser('mock-user-1') });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'mock-user-2' });
    });
  });
});
