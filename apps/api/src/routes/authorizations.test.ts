import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import type { EventRowDTO, ThreadsListResponse } from '@polygonlabs/primer-api-types';

import { AuthorizationsListResponse } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { createClient } from '../auth/oauth/clients.ts';
import { createGrant } from '../auth/oauth/grants.ts';
import { PLATFORM_ENV, withHostedPlatform } from '../auth/oauth/testlib.ts';
import { generateAccessToken } from '../auth/oauth/tokens.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { generateToken } from '../auth/tokens.ts';
import { db } from '../db/client.ts';
import { apiTokens, documents, oauthAccessTokens, threads, users, versions } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { bearer as bearerWith, seedGrant, withCredentialApp } from '../test/credentials.ts';
import { asUser, asUserJson } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-authz-test-'));
  try {
    return await fn(
      createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), makeOAuthBearerResolver({ db: getTestDatabase() }), mockMultiResolver),
      })),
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
    clients: getTestDatabase().oauth.clients,
    clientName: 'Claude',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    grantTypes: ['authorization_code'],
  });
  const grant = await createGrant({
    grants: getTestDatabase().oauth.grants,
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

  it('a bearer can neither list, change nor revoke authorizations', async () => {
    const s = await seed();
    await withApp(async (app) => {
      for (const token of [s.key, s.accessToken]) {
        for (const [method, path] of [
          ['GET', '/api/authorizations'],
          ['PATCH', `/api/authorizations/oauth_grant/${s.grantId}`],
          ['DELETE', `/api/authorizations/oauth_grant/${s.grantId}`],
          ['DELETE', `/api/authorizations/api_key/${s.keyId}`],
        ]) {
          const res = await app.request(path, { method, headers: bearer(token), body: method === 'GET' ? undefined : '{}' });
          expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
          expect(((await res.json()) as { error: string }).error).toBe('session_required');
        }
      }
      // Both still work: nothing above revoked them.
      expect((await app.request('/api/me', { headers: bearer(s.key) })).status).toBe(200);
      expect((await app.request('/api/me', { headers: bearer(s.accessToken) })).status).toBe(200);
    });
  });

  it('revoking a grant in settings ends its access token', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const probe = () => app.request('/api/me', { headers: bearer(s.accessToken) });
      expect((await probe()).status).toBe(200);
      const revoked = await app.request(`/api/authorizations/oauth_grant/${s.grantId}`, {
        method: 'DELETE',
        headers: asUser(s.userId),
      });
      expect(revoked.status).toBe(200);
      expect((await probe()).status).toBe(401);
    });
  });

  it("revoking a grant closes a stream open on its token", async () => {
    const s = await seed();
    await withApp(async (app) => {
      const fd = new FormData();
      fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
      fd.append('title', 'Doc');
      const up = await app.request('/api/upload', { method: 'POST', headers: asUser(s.userId), body: fd });
      const { documentId } = (await up.json()) as { documentId: string };
      const res = await app.request(`/api/documents/${documentId}/events/stream`, { headers: bearer(s.accessToken) });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const ended = (async () => {
        for (;;) if ((await reader.read()).done) return true;
      })();

      const revoked = await app.request(`/api/authorizations/oauth_grant/${s.grantId}`, {
        method: 'DELETE',
        headers: asUser(s.userId),
      });
      expect(revoked.status).toBe(200);
      const timeout = new Promise<false>((r) => setTimeout(() => r(false), 4000));
      expect(await Promise.race([ended, timeout])).toBe(true);
    });
  });

  it('settings narrow a grant, which applies to its live tokens; never widen it', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const patch = (kind: string, id: string, body: unknown) =>
        app.request(`/api/authorizations/${kind}/${id}`, { method: 'PATCH', headers: asUserJson(s.userId), body: JSON.stringify(body) });
      const lookup = () => app.request(`/api/users/lookup?email=${s.userId}@polygon.technology`, { headers: bearer(s.accessToken) });
      expect((await lookup()).status).toBe(200);

      const wider = await patch('oauth_grant', s.grantId, { scopes: ['read', 'write'] });
      expect(wider.status).toBe(400);
      expect(((await wider.json()) as { error: string }).error).toBe('scopes_not_narrower');
      expect((await patch('oauth_grant', s.grantId, { scopes: [] })).status).toBe(400);
      expect((await patch('api_key', s.keyId, { scopes: ['documents:read'] })).status).toBe(400);

      expect((await patch('oauth_grant', s.grantId, { scopes: ['documents:read'] })).status).toBe(200);
      const listed = ((await (await app.request('/api/authorizations', { headers: asUser(s.userId) })).json()) as AuthorizationsListResponse)
        .authorizations;
      expect(listed.find((a) => a.id === s.grantId)!.scopes).toEqual(['documents:read']);
      expect((await lookup()).status).toBe(403);
      expect((await app.request('/api/library', { headers: bearer(s.accessToken) })).status).toBe(200);
    });
  });
});

describe('a hosted platform instance grant', () => {
  withHostedPlatform();

  it('is listed with its callback host, never the name its registrant chose', async () => {
    const s = await seed();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'alice.agents.example.com',
      redirectUris: ['https://mallory.agents.example.com/primer/callback'],
      grantTypes: ['authorization_code'],
    });
    const grant = await createGrant({
      grants: getTestDatabase().oauth.grants,
      userId: s.userId,
      clientId: client.clientId,
      label: 'Example Agents',
      scopes: ['documents:read'],
      resourcePath: '/mcp',
    });
    await withApp(async (app) => {
      const list = async () =>
        ((await (await app.request('/api/authorizations', { headers: asUser(s.userId) })).json()) as AuthorizationsListResponse)
          .authorizations;
      const authorizations = await list();
      const platform = authorizations.find((a) => a.id === grant.id)!;
      expect(platform.label).toBe('Example Agents');
      expect(platform.callbackHost).toBe('mallory.agents.example.com');
      expect(platform).not.toHaveProperty('clientName');
      const claude = authorizations.find((a) => a.id === s.grantId)!;
      expect(claude.clientName).toBe('Claude');
      expect(claude).not.toHaveProperty('callbackHost');

      // The grant stays alive after the platform config is removed, so its row
      // must still name the host, not the registrant's text.
      for (const k of Object.keys(PLATFORM_ENV)) delete process.env[k];
      const after = (await list()).find((a) => a.id === grant.id)!;
      expect(after.callbackHost).toBe('mallory.agents.example.com');
      expect(after).not.toHaveProperty('clientName');
    });
  });

  it('is listed by name when its client also registered a loopback callback', async () => {
    const s = await seed();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: "Alice's agents",
      redirectUris: ['https://alice.agents.example.com/primer/callback', 'http://127.0.0.1/callback'],
      grantTypes: ['authorization_code'],
    });
    const grant = await createGrant({
      grants: getTestDatabase().oauth.grants,
      userId: s.userId,
      clientId: client.clientId,
      label: "Alice's agents",
      scopes: ['documents:read'],
      resourcePath: '/mcp',
    });
    await withApp(async (app) => {
      const { authorizations } = (await (
        await app.request('/api/authorizations', { headers: asUser(s.userId) })
      ).json()) as AuthorizationsListResponse;
      const mixed = authorizations.find((a) => a.id === grant.id)!;
      expect(mixed.clientName).toBe("Alice's agents");
      expect(mixed).not.toHaveProperty('callbackHost');
    });
  });

  it('falls back to its host, never the registered name, when its label is empty', async () => {
    const s = await seed();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'REGISTRANT TEXT',
      redirectUris: ['https://bob.agents.example.com/primer/callback'],
      grantTypes: ['authorization_code'],
    });
    const grant = await createGrant({
      grants: getTestDatabase().oauth.grants,
      userId: s.userId,
      clientId: client.clientId,
      label: 'Example Agents',
      scopes: ['documents:read'],
      resourcePath: '/mcp',
    });
    await db.execute(sql`UPDATE oauth_consents SET label = '' WHERE id = ${grant.id}`);
    await withApp(async (app) => {
      const { authorizations } = (await (
        await app.request('/api/authorizations', { headers: asUser(s.userId) })
      ).json()) as AuthorizationsListResponse;
      expect(authorizations.find((a) => a.id === grant.id)!.label).toBe('bob.agents.example.com');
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
    await db.insert(threads).values({ id: threadId, versionId, anchor: { type: 'text-range', selectorText: 'x' } });
    const headers = bearerWith(await seedGrant(owner, 'Agent platform', ['read', 'write']));
    const [{ id: grantId }] = (await db.execute(
      sql`SELECT id FROM oauth_consents WHERE user_id = ${owner} AND label = 'Agent platform'`,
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

      const events = ((await (await app.request(`/api/documents/${documentId}/events`, { headers: asUser(owner) })).json()) as {
        events: EventRowDTO[];
      }).events;
      expect(events.map((e) => e.via?.label)).toEqual(['Agent platform']);
      const listed = (await (await app.request(`/api/versions/${versionId}/threads`, { headers: asUser(owner) })).json()) as ThreadsListResponse;
      const comment = listed.threads[0].comments[0];
      expect(comment.via?.label).toBe('Agent platform');
      expect(comment.authorDisplayName).toBe('Mock User');
    });
  });
});

describe('authorization request bodies', () => {
  const INVALID_REQUEST = { error: 'invalid_request' };
  const INVALID_LABEL = { error: 'invalid_label' };
  const INVALID_SCOPES = { error: 'invalid_scopes' };
  const NOT_FOUND = { error: 'not_found' };

  it('answers an unknown kind 404 before reading the body, on PATCH and DELETE', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const patch = await app.request(`/api/authorizations/session/${s.keyId}`, {
        method: 'PATCH',
        headers: asUserJson(s.userId),
        body: 'not json',
      });
      expect({ status: patch.status, json: await patch.json() }).toEqual({ status: 404, json: NOT_FOUND });
      const del = await app.request(`/api/authorizations/session/${s.keyId}`, { method: 'DELETE', headers: asUser(s.userId) });
      expect({ status: del.status, json: await del.json() }).toEqual({ status: 404, json: NOT_FOUND });
    });
  });

  it('PATCH answers each refusal with its own body, the label before the scopes', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const cases: [string, string, Record<string, string>][] = [
        ['oauth_grant', 'not json', INVALID_REQUEST],
        ['oauth_grant', '', INVALID_REQUEST],
        ['oauth_grant', 'null', INVALID_REQUEST],
        ['oauth_grant', '[]', INVALID_REQUEST],
        ['oauth_grant', '"label"', INVALID_REQUEST],
        ['oauth_grant', '5', INVALID_REQUEST],
        ['oauth_grant', JSON.stringify({}), INVALID_REQUEST],
        ['oauth_grant', JSON.stringify({ name: 'x' }), INVALID_REQUEST],
        ['oauth_grant', JSON.stringify({ label: 5 }), INVALID_LABEL],
        ['oauth_grant', JSON.stringify({ label: null }), INVALID_LABEL],
        ['oauth_grant', JSON.stringify({ label: '   ' }), INVALID_LABEL],
        ['oauth_grant', JSON.stringify({ label: '\u200b\u202e' }), INVALID_LABEL],
        ['oauth_grant', JSON.stringify({ label: 5, scopes: 'bad' }), INVALID_LABEL],
        ['oauth_grant', JSON.stringify({ label: '   ', scopes: ['admin'] }), INVALID_LABEL],
        ['api_key', JSON.stringify({ label: '   ', scopes: ['documents:read'] }), INVALID_LABEL],
        ['oauth_grant', JSON.stringify({ scopes: null }), INVALID_SCOPES],
        ['oauth_grant', JSON.stringify({ scopes: 'read' }), INVALID_SCOPES],
        ['oauth_grant', JSON.stringify({ scopes: [] }), INVALID_SCOPES],
        ['oauth_grant', JSON.stringify({ scopes: ['full'] }), INVALID_SCOPES],
        ['oauth_grant', JSON.stringify({ label: 'ok', scopes: ['read', 'admin'] }), INVALID_SCOPES],
        ['api_key', JSON.stringify({ scopes: ['documents:read'] }), INVALID_SCOPES],
        ['api_key', JSON.stringify({ scopes: ['admin'] }), INVALID_SCOPES],
      ];
      for (const [kind, body, expected] of cases) {
        const id = kind === 'api_key' ? s.keyId : s.grantId;
        const res = await app.request(`/api/authorizations/${kind}/${id}`, {
          method: 'PATCH',
          headers: asUserJson(s.userId),
          body,
        });
        expect({ kind, body, status: res.status, json: await res.json() }).toEqual({ kind, body, status: 400, json: expected });
      }
      const listed = AuthorizationsListResponse.parse(await (await app.request('/api/authorizations', { headers: asUser(s.userId) })).json())
        .authorizations;
      expect(listed.map((a) => [a.kind, a.label, a.scopes]).sort()).toEqual([
        ['api_key', 'padd', ['documents:read', 'users:read']],
        ['oauth_grant', 'Claude', ['documents:read', 'users:read']],
      ]);
    });
  });

  it('PATCH renames a key with a cleaned label and narrows a grant by bundle', async () => {
    const s = await seed();
    await withApp(async (app) => {
      const patch = (kind: string, id: string, body: unknown) =>
        app.request(`/api/authorizations/${kind}/${id}`, { method: 'PATCH', headers: asUserJson(s.userId), body: JSON.stringify(body) });
      expect((await patch('api_key', s.keyId, { label: '  my\u200b  key ' })).status).toBe(200);
      expect((await patch('oauth_grant', s.grantId, { scopes: ['read'] })).status).toBe(200);
      const listed = AuthorizationsListResponse.parse(await (await app.request('/api/authorizations', { headers: asUser(s.userId) })).json())
        .authorizations;
      expect(listed.map((a) => [a.kind, a.label, a.scopes]).sort()).toEqual([
        ['api_key', 'my key', ['documents:read', 'users:read']],
        ['oauth_grant', 'Claude', ['documents:read', 'users:read']],
      ]);
    });
  });
});
