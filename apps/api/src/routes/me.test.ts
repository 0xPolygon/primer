import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deleteUsers, seedUserRows } from '@primer/db/testing';
import { describe, it, expect } from 'vitest';

import type { MeResponse } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { parseAdminEmails } from '../auth/admin.ts';
import { mockResolver, mockMultiResolver } from '../auth/resolver.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { getTestDatabase } from '../testing/database.ts';

const db = getTestDatabase();

describe('GET /api/me', () => {
  it('returns the current user as MeResponse with isAdmin false by default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-me-'));
    try {
      const app = createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: mockResolver,
        adminEmails: [],
      }));
      const res = await app.request('/api/me');
      expect(res.status).toBe(200);
      const body = (await res.json()) as MeResponse;
      expect(body).toEqual({
        id: 'mock-user-1',
        email: 'mock@polygon.technology',
        displayName: 'Mock User',
        isAdmin: false,
        isServiceAccount: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns isAdmin true when the email is allowlisted (case-insensitive)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-me-admin-'));
    try {
      const app = createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: mockResolver,
        adminEmails: parseAdminEmails('Mock@Polygon.Technology'),
      }));
      const res = await app.request('/api/me');
      expect(res.status).toBe(200);
      const body = (await res.json()) as MeResponse;
      expect(body.isAdmin).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports users.is_service_account, so the Settings form can offer no full access to one', async () => {
    await deleteUsers({ database: db, ids: ['me-flagged', 'me-person'] });
    await seedUserRows({ database: db, rows: [
      { id: 'me-flagged', email: 'me-flagged@service-accounts.invalid', displayName: 'Bot', isServiceAccount: true },
      { id: 'me-person', email: 'me-person@polygon.technology', displayName: 'Pat' },
    ] });
    const root = await mkdtemp(join(tmpdir(), 'primer-me-flag-'));
    try {
      const app = createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: mockMultiResolver,
      }));
      const flagOf = async (id: string) =>
        ((await (await app.request('/api/me', { headers: { 'x-mock-user-id': id } })).json()) as MeResponse).isServiceAccount;
      expect(await flagOf('me-flagged')).toBe(true);
      expect(await flagOf('me-person')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
      await deleteUsers({ database: db, ids: ['me-flagged', 'me-person'] });
    }
  });

  it('returns the user from X-Mock-User-Id when using multi-mock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-me-multi-'));
    try {
      const app = createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: mockMultiResolver,
      }));
      const res = await app.request('/api/me', {
        headers: { 'x-mock-user-id': 'mock-user-2' },
      });
      expect(res.status).toBe(200);
      expect((await res.json()).id).toBe('mock-user-2');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
