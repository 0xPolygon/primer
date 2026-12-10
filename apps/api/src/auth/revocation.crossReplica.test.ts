// Revoking a grant, a key or a session on one replica closes an event stream
// held by another. The "other replica" is a separate Postgres client that
// revokes and notifies; nothing in this process calls recheckAccess.
import { describe, it, expect, afterEach } from 'vitest';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { expandBundles } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { apiTokens, oauthAccessTokens } from '../db/schema.ts';
import { generateToken } from './tokens.ts';
import { createClient } from './oauth/clients.ts';
import { createGrant } from './oauth/grants.ts';
import { generateAccessToken } from './oauth/tokens.ts';
import { startAccessListener } from './revocation.ts';
import { seedSession, withApp, type App } from './oauth/testlib.ts';

async function grantToken(userId: string): Promise<{ token: string; grantId: string }> {
  const client = await createClient({ clientName: 'Replica test', redirectUris: ['http://127.0.0.1/cb'], grantTypes: ['authorization_code'] });
  const scopes = expandBundles(['read', 'write']);
  const grant = await createGrant({ userId, clientId: client.clientId, label: 'test', scopes, resourcePath: '/mcp' });
  const { token, tokenHash } = generateAccessToken();
  await db.insert(oauthAccessTokens).values({
    id: uuidv7(),
    tokenHash,
    userId,
    clientId: client.clientId,
    scopes,
    grantId: grant.id,
    resourcePath: '/mcp',
    expiresAt: new Date(Date.now() + 3600_000),
  });
  return { token, grantId: grant.id };
}

async function openStream(app: App, auth: Record<string, string>) {
  const fd = new FormData();
  fd.append('file', new Blob(['<p>x</p>'], { type: 'text/html' }), 'x.html');
  fd.append('title', 'Streamed');
  const up = await app.request('/api/upload', { method: 'POST', headers: auth, body: fd });
  expect(up.status).toBe(200);
  const { documentId } = (await up.json()) as { documentId: string };
  const res = await app.request(`/api/documents/${documentId}/events/stream`, { headers: auth });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  /** Resolves 'ended' when the server closes the stream, else 'timeout'. */
  return async (timeoutMs: number): Promise<'ended' | 'timeout'> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return 'timeout';
      const timer = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), left));
      const next = await Promise.race([reader.read(), timer]);
      if (next === 'timeout') return 'timeout';
      if (next.done) return 'ended';
    }
  };
}

const otherReplica = () => postgres(process.env.DATABASE_URL!, { max: 1 });

afterEach(() => {
  delete process.env.EVENTS_SSE_KEEPALIVE_MS;
});

describe('revocation across replicas', () => {
  it('a key or a session revoked on another replica closes its stream within one NOTIFY round-trip', async () => {
    process.env.EVENTS_SSE_KEEPALIVE_MS = '25000';
    const stop = startAccessListener();
    const other = otherReplica();
    try {
      await stop.ready;
      const { userId, sid } = await seedSession();
      const key = generateToken();
      const keyId = uuidv7();
      await db.insert(apiTokens).values({
        id: keyId, userId, name: 'replica key', tokenHash: key.tokenHash, tokenPrefix: key.tokenPrefix,
        scopes: expandBundles(['read', 'write']),
      });
      await withApp(async (app) => {
        const keyStream = await openStream(app, { authorization: `Bearer ${key.token}` });
        const sessionStream = await openStream(app, { cookie: `primer_sid=${sid}`, 'x-primer-csrf': '1' });
        expect(await keyStream(100)).toBe('timeout');
        expect(await sessionStream(100)).toBe('timeout');
        await other`UPDATE api_tokens SET revoked_at = now() WHERE id = ${keyId}`;
        await other`SELECT pg_notify('primer_access', ${JSON.stringify({ credentialHash: key.tokenHash })})`;
        expect(await keyStream(2000)).toBe('ended');
        expect(await sessionStream(100)).toBe('timeout');
        await other`DELETE FROM sessions WHERE id = ${sid}`;
        await other`SELECT pg_notify('primer_access', ${JSON.stringify({ userId })})`;
        expect(await sessionStream(2000)).toBe('ended');
      });
    } finally {
      stop();
      await other.end();
    }
  });

  it('a grant revoked on another replica closes the stream within one NOTIFY round-trip', async () => {
    process.env.EVENTS_SSE_KEEPALIVE_MS = '25000';
    const stop = startAccessListener();
    const other = otherReplica();
    try {
      await stop.ready;
      const { userId } = await seedSession();
      const { token, grantId } = await grantToken(userId);
      await withApp(async (app) => {
        const waitForEnd = await openStream(app, { authorization: `Bearer ${token}` });
        expect(await waitForEnd(100)).toBe('timeout');
        await other`DELETE FROM oauth_consents WHERE id = ${grantId}`;
        await other`SELECT pg_notify('primer_access', ${JSON.stringify({ grantId })})`;
        expect(await waitForEnd(2000)).toBe('ended');
      });
    } finally {
      stop();
      await other.end();
    }
  });

  it('with no listener, the stream closes on the next keepalive tick', async () => {
    process.env.EVENTS_SSE_KEEPALIVE_MS = '200';
    const other = otherReplica();
    try {
      const { userId } = await seedSession();
      const { token, grantId } = await grantToken(userId);
      await withApp(async (app) => {
        const waitForEnd = await openStream(app, { authorization: `Bearer ${token}` });
        expect(await waitForEnd(300)).toBe('timeout');
        await other`DELETE FROM oauth_consents WHERE id = ${grantId}`;
        expect(await waitForEnd(2000)).toBe('ended');
      });
    } finally {
      await other.end();
    }
  });

  it('a grant that loses read closes its stream on the next keepalive tick', async () => {
    process.env.EVENTS_SSE_KEEPALIVE_MS = '200';
    const { userId } = await seedSession();
    const { token, grantId } = await grantToken(userId);
    await withApp(async (app) => {
      const waitForEnd = await openStream(app, { authorization: `Bearer ${token}` });
      expect(await waitForEnd(300)).toBe('timeout');
      await db.execute(sql`UPDATE oauth_consents SET scopes = ${JSON.stringify(expandBundles(['write']))}::jsonb WHERE id = ${grantId}`);
      expect(await waitForEnd(2000)).toBe('ended');
    });
  });
});
