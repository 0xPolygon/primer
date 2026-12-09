import { insertThread } from '../testing/threads.ts';
import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { sql } from 'drizzle-orm';
import { createApp } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { createClient } from '../auth/oauth/clients.ts';
import { createGrant } from '../auth/oauth/grants.ts';
import { generateAccessToken } from '../auth/oauth/tokens.ts';
import { generateToken } from '../auth/tokens.ts';
import { db } from '../db/client.ts';
import { apiTokens, documents, oauthAccessTokens, threads, users, versions } from '../db/schema.ts';
import { asUser, asUserJson } from '../test/harness.ts';
import type { AuthorizationsListResponse, EventRowDTO, ThreadsListResponse } from '@polygonlabs/primer-api-types';
import { bearer as bearerWith, seedGrant, withCredentialApp } from '../test/credentials.ts';

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-authz-test-'));
  try {
    return await fn(
      createApp({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: composeResolvers(makeBearerResolver(), makeOAuthBearerResolver(), mockMultiResolver),
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seed() {
  const userId = `authz-${Math.random().toString(36).slice(2, 8)}`;
  await db.insert(users).values({ id: userId, email: `${userId}@polygon.technology`, displayName: userId });
  const key = generateToken();
  const keyId = uuidv7();
  await db.insert(apiTokens).values({
    id: keyId,
    userId,
    name: 'padd',
    tokenHash: key.tokenHash,
    tokenPrefix: key.tokenPrefix,
    scopes: ['documents:read', 'users:read'],
  });
  const client = await createClient({
    clientName: 'Claude',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    grantTypes: ['authorization_code'],
  });
  const grant = await createGrant({
    userId,
    clientId: client.clientId,
    label: 'Claude',
    scopes: ['documents:read', 'users:read'],
    resourcePath: '/mcp',
  });
  const access = generateAccessToken();
  await db.insert(oauthAccessTokens).values({
    id: uuidv7(),
    tokenHash: access.tokenHash,
    userId,
    clientId: client.clientId,
    scopes: ['documents:read', 'users:read'],
    grantId: grant.id,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return { userId, keyId, key: key.token, grantId: grant.id, accessToken: access.token };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

describe('authorizations', () => {
  it('lists keys and grants together; renaming the grant shows the new label', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const list = async () =>
        ((await (await app.request('/api/authorizations', { headers: asUser(s.userId) })).json()) as AuthorizationsListResponse)
          .authorizations;
      const first = await list();
      expect(first.map((a) => [a.kind, a.label]).sort()).toEqual([
        ['api_key', 'padd'],
        ['oauth_grant', 'Claude'],
      ]);
      expect(first.find((a) => a.kind === 'oauth_grant')!.clientName).toBe('Claude');
      const [{ token_prefix }] = (await db.execute(
        sql`SELECT token_prefix FROM api_tokens WHERE id = ${s.keyId}`,
      )) as unknown as { token_prefix: string }[];
      expect(first.find((a) => a.kind === 'api_key')!.tokenPrefix).toBe(token_prefix);

      const renamed = await app.request(`/api/authorizations/oauth_grant/${s.grantId}`, {
        method: 'PATCH',
        headers: asUserJson(s.userId),
        body: JSON.stringify({ label: '  Claude‮ desktop ' }),
      });
      expect(renamed.status).toBe(200);
      expect((await list()).find((a) => a.id === s.grantId)!.label).toBe('Claude desktop');

      // Renaming is session-only.
      const viaBearer = await app.request(`/api/authorizations/api_key/${s.keyId}`, {
        method: 'PATCH',
        headers: bearer(s.key),
        body: JSON.stringify({ label: 'x' }),
      });
      expect(viaBearer.status).toBe(403);
    });
  });

  it('a bearer lists only its own authorization', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const listed = async (token: string) =>
        ((await (await app.request('/api/authorizations', { headers: bearer(token) })).json()) as AuthorizationsListResponse)
          .authorizations.map((a) => [a.kind, a.id]);
      expect(await listed(s.key)).toEqual([['api_key', s.keyId]]);
      expect(await listed(s.accessToken)).toEqual([['oauth_grant', s.grantId]]);
    });
  });

  it('revoking a grant ends its access token; a bearer may revoke only itself', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const probe = () => app.request('/api/authorizations', { headers: bearer(s.accessToken) });
      expect((await probe()).status).toBe(200);

      const other = await app.request(`/api/authorizations/api_key/${s.keyId}`, {
        method: 'DELETE',
        headers: bearer(s.accessToken),
      });
      expect(other.status).toBe(403);

      const revoked = await app.request(`/api/authorizations/oauth_grant/${s.grantId}`, {
        method: 'DELETE',
        headers: asUser(s.userId),
      });
      expect(revoked.status).toBe(200);
      expect((await probe()).status).toBe(401);

      const self = await app.request(`/api/authorizations/api_key/${s.keyId}`, {
        method: 'DELETE',
        headers: bearer(s.key),
      });
      expect(self.status).toBe(200);
    });
  });
});

describe('provenance snapshot', () => {
  it('old events and comments keep the label they were written under after the grant is renamed', async () => {
    const owner = 'mock-user-1';
    const documentId = uuidv7();
    const versionId = uuidv7();
    const threadId = uuidv7();
    await db.insert(documents).values({ id: documentId, title: 'Doc', uploaderId: owner });
    await db.insert(versions).values({ id: versionId, documentId, versionNumber: 1, storageKey: 'k', sizeBytes: 0 });
    await insertThread({ id: threadId, versionId, anchor: { type: 'text-range', selectorText: 'x' } });
    const headers = bearerWith(await seedGrant(owner, 'AidenHQ', ['read', 'write']));
    const [{ id: grantId }] = (await db.execute(
      sql`SELECT id FROM oauth_consents WHERE user_id = ${owner} AND label = 'AidenHQ'`,
    )) as unknown as { id: string }[];

    await withCredentialApp(async (app) => {
      expect((await app.request(`/api/documents/${documentId}/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ events: [{ namespace: 'padd', type: 'note', payload: {}, audience: 'artifact' }] }),
      })).status).toBe(201);
      expect((await app.request(`/api/threads/${threadId}/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body: 'from the grant' }),
      })).status).toBe(201);

      const renamed = await app.request(`/api/authorizations/oauth_grant/${grantId}`, {
        method: 'PATCH',
        headers: asUserJson(owner),
        body: JSON.stringify({ label: 'Renamed' }),
      });
      expect(renamed.status).toBe(200);

      const events = ((await (await app.request(`/api/documents/${documentId}/events?include=lifecycle`, { headers: asUser(owner) })).json()) as {
        events: EventRowDTO[];
      }).events;
      // The padd event and the comment's lifecycle event, both written through the grant.
      expect(events.map((e) => [e.namespace, e.via?.label])).toEqual([
        ['padd', 'AidenHQ'],
        ['primer', 'AidenHQ'],
      ]);
      const listed = (await (await app.request(`/api/versions/${versionId}/threads`, { headers: asUser(owner) })).json()) as ThreadsListResponse;
      const comment = listed.threads[0].comments[0];
      expect(comment.via?.label).toBe('AidenHQ');
      expect(comment.authorDisplayName).toBe('Mock User via AidenHQ');
    });
  });
});
