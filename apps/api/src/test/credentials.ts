import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import type { ApiTokenScope, ConsentScope } from '@polygonlabs/primer-api-types';
import { expandBundles } from '@polygonlabs/primer-api-types';
import { createApp, type AppDeps } from '../app.ts';
import { db } from '../db/client.ts';
import { apiTokens, oauthAccessTokens, oauthClients } from '../db/schema.ts';
import { generateToken } from '../auth/tokens.ts';
import { generateAccessToken } from '../auth/oauth/tokens.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { createGrant } from '../auth/oauth/grants.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';

export type App = ReturnType<typeof createApp>;

/** An app resolving API keys, OAuth tokens and mock sessions, as production composes them. */
export async function withCredentialApp<T>(fn: (app: App) => Promise<T>, deps: Partial<AppDeps> = {}): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-credentials-'));
  try {
    const app = createApp({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeBearerResolver(), makeOAuthBearerResolver(), mockMultiResolver),
      authBaseUrl: 'http://localhost:5173',
      ...deps,
    });
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** An API key for `userId` holding exactly `scopes`. */
export async function seedKey(
  userId: string,
  name: string,
  scopes: readonly ApiTokenScope[],
): Promise<{ id: string; token: string }> {
  const { token, tokenHash, tokenPrefix } = generateToken();
  const id = uuidv7();
  await db.insert(apiTokens).values({ id, userId, name, tokenHash, tokenPrefix, scopes: [...scopes] });
  return { id, token };
}

async function seedClient(name: string): Promise<string> {
  const clientId = `client-${uuidv7()}`;
  await db.insert(oauthClients).values({
    id: uuidv7(),
    clientId,
    clientName: name,
    redirectUris: ['http://localhost/cb'],
    grantTypes: ['authorization_code'],
  });
  return clientId;
}

async function seedAccessToken(
  userId: string,
  clientId: string,
  grantId: string | null,
  scopes: readonly string[],
): Promise<string> {
  const { token, tokenHash } = generateAccessToken();
  await db.insert(oauthAccessTokens).values({
    id: uuidv7(),
    tokenHash,
    userId,
    clientId,
    grantId,
    scopes: [...scopes],
    expiresAt: new Date(Date.now() + 3600_000),
  });
  return token;
}

/** An OAuth grant for `userId` consenting to `bundles`, and an access token on it. */
export async function seedGrant(userId: string, label: string, bundles: ConsentScope[]): Promise<string> {
  const clientId = await seedClient(label);
  const grant = await createGrant({ userId, clientId, label, scopes: expandBundles(bundles), resourcePath: '/mcp' });
  return seedAccessToken(userId, clientId, grant.id, grant.scopes);
}

/** An OAuth access token minted before grants existed (no grant_id);
 *  `consented`: the user's (migrated) grant for its client exists. */
export async function seedLegacyOAuthToken(userId: string, opts: { consented?: boolean } = {}): Promise<string> {
  const clientId = await seedClient('Legacy client');
  if (opts.consented) {
    await createGrant({ userId, clientId, label: '', scopes: expandBundles(['read', 'write', 'share']), resourcePath: '/mcp' });
  }
  return seedAccessToken(userId, clientId, null, ['primer']);
}

export function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra };
}
