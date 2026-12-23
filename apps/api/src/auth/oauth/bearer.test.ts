import { deleteOAuthAccessTokens, deleteOAuthClients, seedOAuthAccessTokenRow, seedUserRow } from '@primer/db/testing';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import type { AppVariables } from '../../app.ts';

import { getTestDatabase } from '../../testing/database.ts';
import { makeOAuthBearerResolver } from './bearer.ts';
import { createClient } from './clients.ts';
import { createGrant } from './grants.ts';
import { generateAccessToken } from './tokens.ts';

const db = getTestDatabase();

async function seedUser(id: string): Promise<void> {
  await seedUserRow({ database: db, id, email: `${id}@x.test`, displayName: id });
}

async function withApp<T>(fn: (app: Hono<{ Variables: AppVariables }>) => Promise<T>): Promise<T> {
  const app = new Hono<{ Variables: AppVariables }>();
  const resolver = makeOAuthBearerResolver({ db: getTestDatabase() });
  app.use('*', async (c, next) => {
    const user = await resolver(c);
    if (user) c.set('user', { ...user, via: user.via! });
    await next();
  });
  app.get('/probe', (c) => {
    const u = c.get('user');
    return u ? c.json({ id: u.id }) : c.json({ error: 'no user' }, 401);
  });
  return fn(app);
}

beforeEach(async () => {
  await deleteOAuthAccessTokens({ database: db });
  await deleteOAuthClients({ database: db });
});

describe('makeOAuthBearerResolver', () => {
  it('resolves a valid primer_oat_ token to its user', async () => {
    await seedUser('user-1');
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'test',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      grantTypes: ['authorization_code'],
    });
    const grant = await createGrant({
      grants: getTestDatabase().oauth.grants,
      userId: 'user-1',
      clientId: client.clientId,
      label: 'test',
      scopes: ['documents:read'],
      resourcePath: '/mcp',
    });
    const seed = async (scopes: string[], grantId: string = grant.id) => {
      const { token, tokenHash } = generateAccessToken();
      await seedOAuthAccessTokenRow({ database: db,
        id: uuidv7(),
        tokenHash,
        userId: 'user-1',
        clientId: client.clientId,
        scopes,
        grantId,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
      return token;
    };
    const valid = await seed(['documents:read']);
    // Refused, never read as access: a token whose stored scopes are
    // unrecognised, or that shares none with its grant.
    const unrecognised = await seed(['primer']);
    const disjoint = await seed(['users:read']);

    await withApp(async (app) => {
      const probe = (token: string) => app.request('/probe', { headers: { authorization: `Bearer ${token}` } });
      const res = await probe(valid);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'user-1' });
      expect((await probe(unrecognised)).status).toBe(401);
      expect((await probe(disjoint)).status).toBe(401);
    });
  });

  it('returns null when the Authorization header is missing', async () => {
    await withApp(async (app) => {
      const res = await app.request('/probe');
      expect(res.status).toBe(401);
    });
  });

  it('returns null when the prefix is not primer_oat_', async () => {
    await withApp(async (app) => {
      const res = await app.request('/probe', {
        headers: { authorization: 'Bearer primer_pat_abc' },
      });
      expect(res.status).toBe(401);
    });
  });

  it('returns null when the token is expired', async () => {
    await seedUser('user-2');
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'test',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      grantTypes: ['authorization_code'],
    });
    const { token, tokenHash } = generateAccessToken();
    await seedOAuthAccessTokenRow({ database: db,
      id: uuidv7(),
      tokenHash,
      userId: 'user-2',
      clientId: client.clientId,
      scopes: ['primer'],
      expiresAt: new Date(Date.now() - 60 * 1000),
    });

    await withApp(async (app) => {
      const res = await app.request('/probe', { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(401);
    });
  });
});

describe('makeOAuthBearerResolver Authorization parsing', () => {
  it('needs the scheme exactly as "Bearer " and reads the token after extra spaces', async () => {
    await seedUser('user-parse');
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'test',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      grantTypes: ['authorization_code'],
    });
    const grant = await createGrant({
      grants: getTestDatabase().oauth.grants,
      userId: 'user-parse',
      clientId: client.clientId,
      label: 'test',
      scopes: ['documents:read'],
      resourcePath: '/mcp',
    });
    const { token, tokenHash } = generateAccessToken();
    await seedOAuthAccessTokenRow({ database: db,
      id: uuidv7(),
      tokenHash,
      userId: 'user-parse',
      clientId: client.clientId,
      scopes: ['documents:read'],
      grantId: grant.id,
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });

    await withApp(async (app) => {
      const probe = (authorization: string) => app.request('/probe', { headers: { authorization } });
      const spaced = await probe(`Bearer   ${token}`);
      expect(spaced.status).toBe(200);
      expect(await spaced.json()).toEqual({ id: 'user-parse' });
      for (const authorization of [`bearer ${token}`, `Bearer${token}`, 'Bearer ']) {
        expect((await probe(authorization)).status).toBe(401);
      }
    });
  });
});
