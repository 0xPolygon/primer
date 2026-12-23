import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deleteApiTokens, readApiTokens, readUsers, seedUserRows } from '@primer/db/testing';
import { describe, it, expect, beforeEach } from 'vitest';

import type { CreateTokenResponse } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { asUserJson } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';
import { composeResolvers, makeBearerResolver } from './bearer.ts';
import { mockMultiResolver } from './resolver.ts';

const db = getTestDatabase();

/**
 * Credential-management routes refuse bearer auth: a token — even an admin's
 * own personal token, or a service account's token — can't mint a sibling
 * credential or manage service accounts.
 */

const SERVICE_ACCOUNT_ID = 'service-claude';

const ADMIN_ID = 'admin-user';
const ADMIN_EMAIL = `${ADMIN_ID}@polygon.technology`;

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-session-only-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), mockMultiResolver),
      adminEmails: [ADMIN_EMAIL],
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type MintKind = 'personal' | 'service';

async function mint(app: ReturnType<typeof createApp>, kind: MintKind): Promise<CreateTokenResponse> {
  const res = await app.request(
    kind === 'service' ? `/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens` : '/api/tokens',
    {
      method: 'POST',
      headers: asUserJson(ADMIN_ID),
      body: JSON.stringify(
        kind === 'service'
          ? { name: 'session-only-test', scopes: ['documents:read'] }
          : { name: 'session-only-test', scopes: ['read'] },
      ),
    },
  );
  expect(res.status).toBe(201);
  return (await res.json()) as CreateTokenResponse;
}

function bearerJson(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

beforeEach(async () => {
  await deleteApiTokens({ database: db });
  await seedUserRows({ database: db, rows: [
      {
        id: SERVICE_ACCOUNT_ID,
        email: 'claude-service@polygon.technology',
        displayName: 'Claude',
        isServiceAccount: true,
      },
      { id: ADMIN_ID, email: ADMIN_EMAIL, displayName: ADMIN_ID },
    ], onConflict: 'ignore' });
});

describe('session-only routes', () => {
  it.each([
    ['personal token of an admin', 'personal'],
    ['service token', 'service'],
  ] as const)('%s gets 403 on every credential-management route', async (_label, kind) => {
    await withApp(async (app) => {
      const { token, summary } = await mint(app, kind);
      const routes: [string, string, unknown?][] = [
        ['POST', '/api/tokens', { name: 'sibling', scopes: ['read'] }],
        ['GET', '/api/service-accounts'],
        ['POST', '/api/service-accounts', { name: 'Sibling' }],
        ['POST', `/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens`, { name: 'sibling', scopes: ['documents:read'] }],
        ['DELETE', `/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens/${summary.id}`],
        ['GET', '/api/admin/stats'],
      ];
      for (const [method, path, body] of routes) {
        const res = await app.request(path, {
          method,
          headers: bearerJson(token),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
        expect(((await res.json()) as { error: string }).error).toBe('session_required');
      }

      // Nothing was minted, created or revoked by the rejected calls.
      const rows = await readApiTokens({ database: db });
      expect(rows.map((r) => r.revokedAt)).toEqual([null]);
      const accounts = await readUsers({ database: db, isServiceAccount: true });
      expect(accounts.map((a) => a.id)).toEqual([SERVICE_ACCOUNT_ID]);
    });
  });

  it('session callers keep access; a bearer may revoke itself but not list tokens', async () => {
    await withApp(async (app) => {
      const stats = await app.request('/api/admin/stats', { headers: asUserJson(ADMIN_ID) });
      expect(stats.status).toBe(200);

      const { token, summary } = await mint(app, 'personal');
      const list = await app.request('/api/tokens', { headers: bearerJson(token) });
      expect(list.status).toBe(403);

      const revoke = await app.request(`/api/tokens/${summary.id}`, {
        method: 'DELETE',
        headers: bearerJson(token),
      });
      expect(revoke.status).toBe(200);
    });
  });
});
