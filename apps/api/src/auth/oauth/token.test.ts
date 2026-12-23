import { createHash, randomBytes } from 'node:crypto';

import { deleteOAuthAccessTokens, deleteOAuthAuthorizationCodes, deleteOAuthClients, deleteOAuthRefreshTokens, deleteUsersByIdPrefix, readOAuthAccessTokens, readOAuthAuthorizationCodes, readOAuthGrants, readOAuthRefreshTokens, seedOAuthAuthorizationCodeRow, seedUserRow } from '@primer/db/testing';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import { expandConsent } from '@polygonlabs/primer-api-types';

import type {OAuthClientRow} from './clients.ts';

import { getTestDatabase } from '../../testing/database.ts';
import { createClient  } from './clients.ts';
import { createGrant, narrowGrant } from './grants.ts';
import { registerOAuthTokenRoute } from './token.ts';
import { hashHex } from './tokens.ts';

const db = getTestDatabase();

const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

function makeApp(): Hono {
  const app = new Hono();
  registerOAuthTokenRoute(app, { issuer: 'http://localhost:5173', db: getTestDatabase() });
  return app;
}

async function seedUser(): Promise<string> {
  const id = `u-${Math.random().toString(36).slice(2, 8)}`;
  await seedUserRow({ database: db, id, email: `${id}@x.test`, displayName: id });
  return id;
}

async function seedClient(): Promise<OAuthClientRow> {
  return createClient({
    clients: getTestDatabase().oauth.clients,
    clientName: 'Claude',
    redirectUris: [REDIRECT_URI],
    grantTypes: ['authorization_code', 'refresh_token'],
  });
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}

async function seedAuthCode(
  clientId: string,
  userId: string,
  overrides: { challenge: string; redirectUri?: string; expiresAt?: Date },
): Promise<{ code: string }> {
  const code = randomBytes(32).toString('base64url');
  const scopes = expandConsent('primer')!;
  const grant = await createGrant({ grants: getTestDatabase().oauth.grants, userId, clientId, label: 'Claude', scopes, resourcePath: '/mcp' });
  await seedOAuthAuthorizationCodeRow({ database: db,
    id: uuidv7(),
    codeHash: hashHex(code),
    userId,
    clientId,
    redirectUri: overrides.redirectUri ?? REDIRECT_URI,
    codeChallenge: overrides.challenge,
    codeChallengeMethod: 'S256',
    scopes,
    grantId: grant.id,
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 5 * 60 * 1000),
  });
  return { code };
}

beforeEach(async () => {
  await deleteOAuthAccessTokens({ database: db });
  await deleteOAuthRefreshTokens({ database: db });
  await deleteOAuthAuthorizationCodes({ database: db });
  await deleteOAuthClients({ database: db });
  await deleteUsersByIdPrefix({ database: db, prefixes: ['u-', 'mcp-'] });
});

describe('POST /oauth/token — grant_type=authorization_code', () => {
  it('mints access + refresh on the happy path and marks the code consumed', async () => {
    const userId = await seedUser();
    const client = await seedClient();
    const { verifier, challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, { challenge });

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: client.clientId,
    });
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.token_type).toBe('bearer');
    expect(typeof json.access_token).toBe('string');
    expect(typeof json.refresh_token).toBe('string');
    expect(json.expires_in).toBe(3600);
    expect(json.scope).toBe('read write share');

    const consumed = await readOAuthAuthorizationCodes({ database: db, codeHash: hashHex(code) });
    expect(consumed[0].consumedAt).not.toBeNull();
  });

  it('returns invalid_grant for a consumed code', async () => {
    const userId = await seedUser();
    const client = await seedClient();
    const { verifier, challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, { challenge });

    const doPost = () =>
      makeApp().request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: REDIRECT_URI,
          client_id: client.clientId,
        }).toString(),
      });

    expect((await doPost()).status).toBe(200);
    const second = await doPost();
    expect(second.status).toBe(400);
    expect((await second.json()).error).toBe('invalid_grant');
  });

  it('returns invalid_grant on PKCE mismatch', async () => {
    const userId = await seedUser();
    const client = await seedClient();
    const { challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, { challenge });

    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: 'wrong-verifier',
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
      }).toString(),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_grant');
  });

  it('returns invalid_grant on redirect_uri mismatch', async () => {
    const userId = await seedUser();
    const client = await seedClient();
    const { verifier, challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, { challenge });

    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: 'https://other.example.com/cb',
        client_id: client.clientId,
      }).toString(),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_grant');
  });

  it('returns invalid_grant on expired code', async () => {
    const userId = await seedUser();
    const client = await seedClient();
    const { verifier, challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, {
      challenge,
      expiresAt: new Date(Date.now() - 1000),
    });
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
      }).toString(),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_grant');
  });

  it('returns invalid_client on unknown client_id', async () => {
    const userId = await seedUser();
    const client = await seedClient();
    const { verifier, challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, { challenge });
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: 'not-a-real-client',
      }).toString(),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_client');
  });
});

describe('POST /oauth/token — grant_type=refresh_token', () => {
  async function issueInitialTokens(): Promise<{ client: OAuthClientRow; userId: string; refresh: string }> {
    const userId = await seedUser();
    const client = await seedClient();
    const { verifier, challenge } = pkcePair();
    const { code } = await seedAuthCode(client.clientId, userId, { challenge });
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
      }).toString(),
    });
    const json = await res.json();
    return { client, userId, refresh: json.refresh_token };
  }

  it('reports the fine scopes a narrowed grant kept on a refresh', async () => {
    const { client, userId, refresh } = await issueInitialTokens();
    const [{ id }] = await readOAuthGrants({ database: db, userId, clientId: client.clientId });
    expect(await narrowGrant({ grants: getTestDatabase().oauth.grants, userId, grantId: id, scopes: ['documents:read'] })).toBe('ok');
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: client.clientId }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).scope).toBe('documents:read');
  });

  it('rotates the refresh token on successful refresh', async () => {
    const { client, refresh } = await issueInitialTokens();
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refresh,
        client_id: client.clientId,
      }).toString(),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.access_token).toBeTruthy();
    expect(json.refresh_token).toBeTruthy();
    expect(json.refresh_token).not.toBe(refresh);
  });

  it('revokes the whole grant on reuse of a rotated refresh token', async () => {
    const { client, userId, refresh } = await issueInitialTokens();
    const refreshWith = (token: string) =>
      makeApp().request('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: client.clientId }).toString(),
      });
    const count = async (table: 'oauth_consents' | 'oauth_access_tokens' | 'oauth_refresh_tokens') => {
      const rows = {
        oauth_consents: readOAuthGrants,
        oauth_access_tokens: readOAuthAccessTokens,
        oauth_refresh_tokens: readOAuthRefreshTokens,
      }[table];
      return (await rows({ database: db, userId })).length;
    };
    // First refresh — rotates the presented token.
    const first = await refreshWith(refresh);
    expect(first.status).toBe(200);
    const rotated = (await first.json()).refresh_token as string;
    expect([await count('oauth_consents'), await count('oauth_access_tokens'), await count('oauth_refresh_tokens')]).toEqual([1, 2, 2]);

    // Replay the original refresh — must trip reuse detection.
    const replay = await refreshWith(refresh);
    expect(replay.status).toBe(400);
    expect((await replay.json()).error).toBe('invalid_grant');

    // The grant and every token under it are gone, and the rotated token no longer works.
    expect([await count('oauth_consents'), await count('oauth_access_tokens'), await count('oauth_refresh_tokens')]).toEqual([0, 0, 0]);
    expect((await refreshWith(rotated)).status).toBe(400);
  });

  it('returns unsupported_grant_type for unknown grants', async () => {
    const res = await makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password' }).toString(),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('unsupported_grant_type');
  });
});

describe('POST /oauth/token — refusals keep their RFC 6749 bodies', () => {
  const post = (form: string) =>
    makeApp().request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    });

  it('names the grant type it does not support, reading the first value sent', async () => {
    const cases: [string, string][] = [
      ['', 'grant_type='],
      ['grant_type=password', 'grant_type=password'],
      ['grant_type=password&grant_type=refresh_token', 'grant_type=password'],
    ];
    for (const [form, description] of cases) {
      const res = await post(form);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'unsupported_grant_type', error_description: description });
    }
  });

  it('requires every authorization_code field, non-empty', async () => {
    for (const form of [
      'grant_type=authorization_code',
      'grant_type=authorization_code&code=c&code_verifier=v&redirect_uri=r&client_id=',
    ]) {
      const res = await post(form);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'invalid_request',
        error_description: 'code, code_verifier, redirect_uri, client_id required',
      });
    }
  });

  it('requires a refresh token and a client, non-empty', async () => {
    for (const form of ['grant_type=refresh_token&client_id=x', 'grant_type=refresh_token&refresh_token=&client_id=x']) {
      const res = await post(form);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request', error_description: 'refresh_token, client_id required' });
    }
  });
});
