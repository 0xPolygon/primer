import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { CONSENT_SCOPES, expandBundles, FULL_ACCESS } from '@polygonlabs/primer-api-types';
import { createApp } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOktaResolver } from '../auth/resolver.ts';
import { makeMockOktaAdapter } from '../auth/okta.ts';
import { generateToken } from '../auth/tokens.ts';
import { db } from '../db/client.ts';
import { apiTokens, documents, users, versions } from '../db/schema.ts';
import { listKeys, provision, revokeKey } from './provision.ts';

const ISSUER = 'https://idp.example.test';
const principal = { issuer: ISSUER, subject: 'aiden-sub-1', email: 'aiden@polygon.technology', name: 'Aiden' };

beforeEach(() => {
  process.env.OKTA_ISSUER = ISSUER;
});

async function withApp<T>(
  fn: (app: ReturnType<typeof createApp>) => Promise<T>,
  claims?: { sub: string; email: string; name: string },
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-provision-test-'));
  try {
    return await fn(
      createApp({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: composeResolvers(makeBearerResolver(), makeOktaResolver({ cookieName: 'primer_sid' })),
        oktaAdapter: makeMockOktaAdapter({ claims }),
        authCookieName: 'primer_sid',
        authStateCookieName: 'primer_auth_state',
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const keySpec = (t: ReturnType<typeof generateToken>) => ({
  sha256: t.tokenHash,
  prefix: t.tokenPrefix,
  label: 'Agent platform',
  scopes: ['read', 'write', 'share'] as ('read' | 'write' | 'share')[],
});

describe('provision', () => {
  it('is idempotent, and the key works with read + write + share', async () => {
    const t = generateToken();
    const first = await provision({ principal, key: keySpec(t) });
    const second = await provision({ principal, key: keySpec(t) });
    expect(first.changed).toBe(true);
    expect(second).toEqual({ ...first, changed: false });

    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, first.keyId!));
    expect([...row!.scopes!].sort()).toEqual(expandBundles(['read', 'write', 'share']).sort());

    await withApp(async (app) => {
      const headers = { authorization: `Bearer ${t.token}` };
      const fd = new FormData();
      fd.append('file', new Blob(['<html><body>hi</body></html>'], { type: 'text/html' }), 'a.html');
      fd.append('title', 'Provisioned');
      fd.append('visibility', 'org');
      const res = await app.request('/api/upload', { method: 'POST', headers, body: fd });
      expect(res.status).toBe(200);
      const { documentId } = (await res.json()) as { documentId: string };
      const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(doc!.visibility).toBe('org');
      expect(doc!.uploaderId).toBe('aiden-sub-1');
    });
  });

  it('updates a changed spec, and refuses a revoked key or a foreign issuer', async () => {
    const t = generateToken();
    const first = await provision({ principal, key: keySpec(t) });
    const widened = await provision({ principal, key: { ...keySpec(t), scopes: 'full' } });
    expect(widened.changed).toBe(true);
    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, first.keyId!));
    expect([...row!.scopes!].sort()).toEqual([...FULL_ACCESS].sort());

    await expect(provision({ principal: { ...principal, issuer: 'https://other.example' } })).rejects.toThrow(/issuer/);

    await db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, first.keyId!));
    await expect(provision({ principal, key: keySpec(t) })).rejects.toThrow(/revoked/);
  });

  it('refuses an existing person, a full-access service key, and never rewrites an email or name', async () => {
    await db.insert(users).values({ id: 'person-1', email: 'p@polygon.technology', displayName: 'Pat' });
    const t = generateToken();
    await expect(
      provision({ principal: { issuer: ISSUER, subject: 'person-1', email: 'x@polygon.technology', name: 'X' }, key: keySpec(t) }),
    ).rejects.toThrow(/existing person/);
    const [pat] = await db.select().from(users).where(eq(users.id, 'person-1'));
    expect([pat!.email, pat!.displayName]).toEqual(['p@polygon.technology', 'Pat']);

    const svc = { service: 'svc-bot', email: 'bot@polygon.technology', name: 'Bot' };
    await expect(provision({ principal: svc, key: { ...keySpec(t), scopes: 'full' } })).rejects.toThrow(/full access/);
    await expect(
      provision({ principal: svc, key: { ...keySpec(t), scopes: [...CONSENT_SCOPES] } }),
    ).rejects.toThrow(/full access/);
    await expect(provision({ principal: svc, key: { ...keySpec(t), scopes: ['read'] } })).resolves.toMatchObject({ changed: true });
  });

  it('lists a principal\'s keys and revokes one by id', async () => {
    const t = generateToken();
    const { principalId, keyId } = await provision({ principal, key: keySpec(t) });
    const [listed] = await listKeys(principalId);
    expect(listed).toMatchObject({ id: keyId, label: 'Agent platform', prefix: t.tokenPrefix, expiresAt: null, revokedAt: null });
    expect([...listed!.scopes].sort()).toEqual(expandBundles(['read', 'write', 'share']).sort());
    expect(await revokeKey(keyId!)).toEqual({ keyId, changed: true });
    expect(await revokeKey(keyId!)).toEqual({ keyId, changed: false });
    expect((await listKeys(principalId))[0]!.revokedAt).not.toBeNull();
    await expect(revokeKey(uuidv7())).rejects.toThrow(/no key/);
  });

  it('maps (issuer, sub) to an existing principal that keeps its documents', async () => {
    await db.insert(users).values({ id: 'proxy:u_abc', email: 'old@polygon.technology', displayName: 'Old' });
    const docId = uuidv7();
    await db.insert(documents).values({ id: docId, title: 'Mine', uploaderId: 'proxy:u_abc', visibility: 'org' });
    await db.insert(versions).values({ id: uuidv7(), documentId: docId, versionNumber: 1, storageKey: 'k', sizeBytes: 1 });

    const res = await provision({
      principal: { issuer: ISSUER, subject: 'proxy:u_abc', email: 'old@polygon.technology', name: 'Old' },
    });
    expect(res.principalId).toBe('proxy:u_abc');
    expect(await db.select().from(users).where(eq(users.id, 'proxy:u_abc'))).toHaveLength(1);

    await withApp(
      async (app) => {
        const login = await app.request('/auth/login', { redirect: 'manual' });
        const state = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
        const cb = await app.request('/auth/callback?code=c&state=mock-state', {
          redirect: 'manual',
          headers: { cookie: state },
        });
        const sid = /primer_sid=[^;]+/.exec(cb.headers.get('set-cookie') ?? '')![0];
        const doc = await app.request(`/api/documents/${docId}`, { headers: { cookie: sid } });
        expect(doc.status).toBe(200);
        expect(((await doc.json()) as { myRole: string }).myRole).toBe('owner');
      },
      { sub: 'proxy:u_abc', email: 'old@polygon.technology', name: 'Old' },
    );
  });
});
