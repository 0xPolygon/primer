import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deleteOAuthAccessTokens, deleteOAuthClients, seedOAuthAccessTokenRow, seedUserRow } from '@primer/db/testing';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import { FULL_ACCESS } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { composeResolvers } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { createClient } from '../auth/oauth/clients.ts';
import { createGrant } from '../auth/oauth/grants.ts';
import { generateAccessToken } from '../auth/oauth/tokens.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { getTestDatabase } from '../testing/database.ts';

const db = getTestDatabase();

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-mcp-transport-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeOAuthBearerResolver({ db: getTestDatabase() })),
      authBaseUrl: 'http://localhost:5173',
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seedAccessToken(): Promise<{ token: string; userId: string }> {
  const userId = `mcp-${Math.random().toString(36).slice(2, 8)}`;
  await seedUserRow({ database: db, id: userId, email: `${userId}@x.test`, displayName: userId });
  const client = await createClient({
    clients: getTestDatabase().oauth.clients,
    clientName: 'test',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    grantTypes: ['authorization_code'],
  });
  const grant = await createGrant({ grants: getTestDatabase().oauth.grants, userId, clientId: client.clientId, label: 'test', scopes: FULL_ACCESS, resourcePath: '/mcp' });
  const { token, tokenHash } = generateAccessToken();
  await seedOAuthAccessTokenRow({ database: db,
    id: uuidv7(),
    tokenHash,
    userId,
    clientId: client.clientId,
    scopes: [...FULL_ACCESS],
    grantId: grant.id,
    expiresAt: new Date(Date.now() + 3600 * 1000),
  });
  return { token, userId };
}

beforeEach(async () => {
  await deleteOAuthAccessTokens({ database: db });
  await deleteOAuthClients({ database: db });
});

describe('POST /mcp', () => {
  it('returns 401 with WWW-Authenticate when no bearer is present', async () => {
    await withApp(async (app) => {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(res.status).toBe(401);
      const wwwAuth = res.headers.get('www-authenticate') ?? '';
      expect(wwwAuth).toMatch(/^Bearer/);
      expect(wwwAuth).toContain('resource_metadata=');
    });
  });

  it('lists the registered tools for an authenticated request', async () => {
    const { token } = await seedAccessToken();
    await withApp(async (app) => {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      const expected = [
        'primer_whoami',
        'primer_get_document',
        'primer_list_versions',
        'primer_get_comments',
        'primer_create_document',
        'primer_add_version',
        'primer_resolve_url',
        'primer_list_documents',
        'primer_find_document',
        'primer_get_document_comments',
        'primer_get_all_comments',
      ];
      for (const name of expected) {
        expect(text).toContain(name);
      }
    });
  });
});
