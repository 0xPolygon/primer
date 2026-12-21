import { randomBytes, randomUUID } from 'node:crypto';

import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Database } from '../src/create.ts';
import type { NewTokenPair } from '../src/oauth/tokens.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { oauthClients, users } from '../src/schema.ts';

// The OAuth composites that write more than one row, driven to a failure
// part-way through on real rows. No route test reaches these failures: the
// token route never makes a hash that is already stored.

let database!: Database;
const run = randomUUID();
const userIds: string[] = [];
const clientIds: string[] = [];

function newPair(): NewTokenPair {
  const now = Date.now();
  return {
    accessTokenId: randomUUID(),
    accessTokenHash: randomBytes(32).toString('hex'),
    accessExpiresAt: new Date(now + 3_600_000),
    refreshTokenId: randomUUID(),
    refreshTokenHash: randomBytes(32).toString('hex'),
    refreshExpiresAt: new Date(now + 30 * 86_400_000),
  };
}

/** A user, a client and a grant reading documents, through the package. */
async function seedGrant(label: string): Promise<{ grantId: string; clientId: string }> {
  const userId = `oauth-test-${label}-${run}`;
  userIds.push(userId);
  await database.users.upsertFromSignIn({ id: userId, email: `${label}@example.test`, displayName: label, markAsServiceAccount: false });
  const clientId = `oauth-test-${label}-${run}`;
  clientIds.push(clientId);
  await database.oauth.clients.createClient({
    id: randomUUID(),
    clientId,
    clientName: label,
    redirectUris: ['https://example.test/cb'],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethod: 'none',
  });
  const grantId = randomUUID();
  await database.oauth.grants.insertGrant({ id: grantId, userId, clientId, scopes: ['documents:read'], label: '', resourcePath: '/mcp' });
  return { grantId, clientId };
}

beforeAll(() => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(users).where(inArray(users.id, userIds));
  await db.delete(oauthClients).where(inArray(oauthClients.clientId, clientIds));
  await database.close();
});

describe('oauth.tokens.issueForAuthorizationCode', () => {
  // Defect caught: the access token stored outside the transaction that
  // stores its refresh token, so a failed issue leaves a live access token
  // the client never received.
  it('stores neither token when the refresh token cannot be stored', async () => {
    const { grantId } = await seedGrant('issue');
    const first = newPair();
    expect(
      await database.oauth.tokens.issueForAuthorizationCode({ grantId, requestedScopes: ['documents:read'], familyId: randomUUID(), tokens: first }),
    ).toEqual({ scopes: ['documents:read'] });

    const clash = { ...newPair(), refreshTokenHash: first.refreshTokenHash };
    await expect(
      database.oauth.tokens.issueForAuthorizationCode({ grantId, requestedScopes: ['documents:read'], familyId: randomUUID(), tokens: clash }),
    ).rejects.toThrow();
    expect(await database.oauth.accessTokens.findLiveByHash({ tokenHash: clash.accessTokenHash })).toBeNull();
    expect(await database.oauth.accessTokens.findLiveByHash({ tokenHash: first.accessTokenHash })).not.toBeNull();
  });
});

describe('oauth.tokens.rotateRefreshToken', () => {
  // Defect caught: the rotation mark committed apart from the new tokens, so
  // a refresh that fails part-way burns the presented token; the client's
  // retry with it is then taken for reuse and deletes the grant.
  it('leaves the presented token unrotated when the new tokens cannot be stored', async () => {
    const { grantId, clientId } = await seedGrant('rotate');
    const first = newPair();
    await database.oauth.tokens.issueForAuthorizationCode({ grantId, requestedScopes: ['documents:read'], familyId: randomUUID(), tokens: first });

    const rotate = (tokens: NewTokenPair) =>
      database.oauth.tokens.rotateRefreshToken({ tokenHash: first.refreshTokenHash, clientId, audience: 'any', now: new Date(), tokens });
    const clash = { ...newPair(), refreshTokenHash: first.refreshTokenHash };
    await expect(rotate(clash)).rejects.toThrow();
    expect(await database.oauth.accessTokens.findLiveByHash({ tokenHash: clash.accessTokenHash })).toBeNull();

    expect(await rotate(newPair())).toEqual({ outcome: 'rotated', scopes: ['documents:read'] });
    expect(await database.oauth.grants.getGrant({ grantId })).not.toBeNull();
  });
});
