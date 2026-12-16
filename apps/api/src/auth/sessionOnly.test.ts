import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createApp } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { composeResolvers, makeBearerResolver } from './bearer.ts';
import { mockMultiResolver } from './resolver.ts';
import { db } from '../db/client.ts';
import { apiTokens, users } from '../db/schema.ts';
import { asUserJson } from '../test/harness.ts';
import type { CreateTokenResponse } from '@polygonlabs/primer-api-types';

/**
 * Credential-management routes refuse bearer auth: a token — even an admin's
 * own personal token, or a service account's token — can't mint a sibling
 * credential, approve a device login, or manage service accounts.
 */

const SERVICE_ACCOUNT_ID = 'service-claude';

const ADMIN_ID = 'admin-user';
const ADMIN_EMAIL = `${ADMIN_ID}@polygon.technology`;

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-session-only-'));
  try {
    const app = createApp({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeBearerResolver(), mockMultiResolver),
      adminEmails: [ADMIN_EMAIL],
    });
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
      // Service tokens must be scoped; the personal token stays unrestricted.
      body: JSON.stringify(
        kind === 'service'
          ? { name: 'session-only-test', scopes: ['documents:read'] }
          : { name: 'session-only-test' },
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
  await db.delete(apiTokens);
  await db
    .insert(users)
    .values([
      {
        id: SERVICE_ACCOUNT_ID,
        email: 'claude-service@polygon.technology',
        displayName: 'Claude',
        isServiceAccount: true,
      },
      { id: ADMIN_ID, email: ADMIN_EMAIL, displayName: ADMIN_ID },
    ])
    .onConflictDoNothing();
});

describe('session-only routes', () => {
  it.each([
    ['personal token of an admin', 'personal'],
    ['service token', 'service'],
  ] as const)('%s gets 403 on every credential-management route', async (_label, kind) => {
    // An unrestricted token is stopped by sessionOnly; a scoped one already
    // by the scope check, since none of these routes has a scope.
    const expectedError = kind === 'personal' ? 'session_required' : 'insufficient_scope';
    await withApp(async (app) => {
      const { token, summary } = await mint(app, kind);
      const routes: [string, string, unknown?][] = [
        ['POST', '/api/tokens', { name: 'sibling' }],
        ['GET', '/api/service-accounts'],
        ['POST', '/api/service-accounts', { name: 'Sibling' }],
        ['POST', `/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens`, { name: 'sibling', scopes: ['documents:read'] }],
        ['DELETE', `/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens/${summary.id}`],
        ['POST', '/api/device/approve', { userCode: 'ABCD-EFGH' }],
        ['POST', '/api/device/deny', { userCode: 'ABCD-EFGH' }],
        ['GET', '/api/admin/stats'],
      ];
      for (const [method, path, body] of routes) {
        const res = await app.request(path, {
          method,
          headers: bearerJson(token),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
        expect(((await res.json()) as { error: string }).error).toBe(expectedError);
      }

      // Nothing was minted, created or revoked by the rejected calls.
      const rows = await db.select().from(apiTokens);
      expect(rows.map((r) => r.revokedAt)).toEqual([null]);
      const accounts = await db.select().from(users).where(eq(users.isServiceAccount, true));
      expect(accounts.map((a) => a.id)).toEqual([SERVICE_ACCOUNT_ID]);
    });
  });

  it('a bearer cannot approve a device login started by someone else', async () => {
    await withApp(async (app) => {
      const { token } = await mint(app, 'service');
      const start = await app.request('/api/device/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const { deviceCode, userCode } = (await start.json()) as { deviceCode: string; userCode: string };

      const approve = await app.request('/api/device/approve', {
        method: 'POST',
        headers: bearerJson(token),
        body: JSON.stringify({ userCode }),
      });
      expect(approve.status).toBe(403);

      const poll = await app.request('/api/device/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceCode }),
      });
      expect(poll.status).toBe(400);
      expect(((await poll.json()) as { error: string }).error).toBe('authorization_pending');
    });
  });

  it('session callers keep access; bearers can still list and revoke their own tokens', async () => {
    await withApp(async (app) => {
      const stats = await app.request('/api/admin/stats', { headers: asUserJson(ADMIN_ID) });
      expect(stats.status).toBe(200);

      const { token, summary } = await mint(app, 'personal');
      const list = await app.request('/api/tokens', { headers: bearerJson(token) });
      expect(list.status).toBe(200);

      const revoke = await app.request(`/api/tokens/${summary.id}`, {
        method: 'DELETE',
        headers: bearerJson(token),
      });
      expect(revoke.status).toBe(200);
    });
  });
});
