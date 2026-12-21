
import { deleteOAuthAccessTokens, deleteOAuthClients, deleteOAuthRefreshTokens, readOAuthAccessTokens, readOAuthRefreshTokens, seedOAuthAccessTokenRow, seedOAuthRefreshTokenRow, seedUserRow } from '@primer/db/testing';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import { getTestDatabase } from '../../testing/database.ts';
import { createClient } from './clients.ts';
import { createGrant } from './grants.ts';
import { registerOAuthRevocationRoute } from './revoke.ts';
import { generateAccessToken, generateRefreshToken } from './tokens.ts';

const db = getTestDatabase();

async function seed(): Promise<{ userId: string; clientId: string }> {
  const userId = `u-${Math.random().toString(36).slice(2, 8)}`;
  await seedUserRow({ database: db, id: userId, email: `${userId}@x.test`, displayName: userId });
  const client = await createClient({
    clients: getTestDatabase().oauth.clients,
    clientName: 'C',
    redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    grantTypes: ['authorization_code'],
  });
  return { userId, clientId: client.clientId };
}

function makeApp(): Hono {
  const app = new Hono();
  registerOAuthRevocationRoute(app, { db: getTestDatabase() });
  return app;
}

beforeEach(async () => {
  await deleteOAuthAccessTokens({ database: db });
  await deleteOAuthRefreshTokens({ database: db });
  await deleteOAuthClients({ database: db });
});

describe('POST /oauth/revoke', () => {
  it('revokes a refresh token family and the access tokens issued to it', async () => {
    const { userId, clientId } = await seed();
    const familyId = uuidv7();
    const otherFamily = uuidv7();
    const loginAccess = generateAccessToken();
    const otherAccess = generateAccessToken();
    for (const [t, fam] of [[loginAccess, familyId], [otherAccess, otherFamily]] as const) {
      await seedOAuthAccessTokenRow({ database: db,
        id: uuidv7(),
        tokenHash: t.tokenHash,
        userId,
        clientId,
        scopes: ['primer'],
        familyId: fam,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
    }
    const first = generateRefreshToken();
    const second = generateRefreshToken();
    for (const t of [first, second]) {
      await seedOAuthRefreshTokenRow({ database: db,
        id: uuidv7(),
        familyId,
        tokenHash: t.tokenHash,
        userId,
        clientId,
        scopes: ['primer'],
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
    }
    const res = await makeApp().request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: first.token }).toString(),
    });
    expect(res.status).toBe(200);

    const rows = await readOAuthRefreshTokens({ database: db, familyId });
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
    const access = await readOAuthAccessTokens({ database: db });
    expect(access.map((r) => r.tokenHash)).toEqual([otherAccess.tokenHash]);
  });

  it('deletes an access token', async () => {
    const { userId, clientId } = await seed();
    const t = generateAccessToken();
    await seedOAuthAccessTokenRow({ database: db,
      id: uuidv7(),
      tokenHash: t.tokenHash,
      userId,
      clientId,
      scopes: ['primer'],
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });
    const res = await makeApp().request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: t.token }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await readOAuthAccessTokens({ database: db, tokenHash: t.tokenHash })).toHaveLength(0);
  });

  it('revoking one login leaves other logins under the same grant working', async () => {
    const { userId, clientId } = await seed();
    const grant = await createGrant({ grants: getTestDatabase().oauth.grants, userId, clientId, label: '', scopes: ['documents:read'], resourcePath: '/mcp' });
    const mine = generateRefreshToken();
    const other = generateRefreshToken();
    const otherFamily = uuidv7();
    for (const [t, familyId] of [[mine, uuidv7()], [other, otherFamily]] as const) {
      await seedOAuthRefreshTokenRow({ database: db,
        id: uuidv7(),
        familyId,
        tokenHash: t.tokenHash,
        userId,
        clientId,
        scopes: ['documents:read'],
        grantId: grant.id,
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });
    }
    const res = await makeApp().request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: mine.token }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await getTestDatabase().oauth.grants.getGrant({ grantId: grant.id })).not.toBeNull();
    const rows = await readOAuthRefreshTokens({ database: db, familyId: otherFamily });
    expect(rows[0].revokedAt).toBeNull();
  });

  it('returns 200 for an unknown token', async () => {
    const res = await makeApp().request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'primer_ort_nope' }).toString(),
    });
    expect(res.status).toBe(200);
  });
});
