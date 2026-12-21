import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq, inArray } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import { CONSENT_SCOPES, expandBundles, FULL_ACCESS } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeMockOktaAdapter } from '../auth/okta.ts';
import { makeOktaResolver } from '../auth/resolver.ts';
import { generateToken } from '../auth/tokens.ts';
import { db } from '../db/client.ts';
import { apiTokens, documents, users, versions } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { getTestDatabase } from '../testing/database.ts';
import * as job from './provision.ts';

// The functions under test, bound to the test database once.
const provision = (input: unknown) => job.provision(getTestDatabase().provisioning, input);
const listKeys = (principalId: string) => job.listKeys(getTestDatabase().apiTokens, principalId);
const revokeKey = (keyId: string) => job.revokeKey(getTestDatabase().apiTokens, keyId);

const ISSUER = 'https://idp.example.test';
const principal = { issuer: ISSUER, subject: 'alice-sub-1', email: 'alice@example.com', name: 'Alice' };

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
      createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), makeOktaResolver({ cookieName: 'primer_sid', db: getTestDatabase() })),
        oktaAdapter: makeMockOktaAdapter({ claims }),
        authCookieName: 'primer_sid',
        authStateCookieName: 'primer_auth_state',
      })),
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
      expect(doc!.uploaderId).toBe('alice-sub-1');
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

  it('names only principals it created, in the form it created them, and never rewrites an email or name', async () => {
    // A person who signed in, and the seeded service row: refused even when email and name match.
    await db.insert(users).values([
      { id: 'person-1', email: 'p@polygon.technology', displayName: 'Pat' },
      { id: 'service-claude', email: 'claude-service@polygon.technology', displayName: 'Claude' },
    ]);
    const t = generateToken();
    for (const p of [
      { issuer: ISSUER, subject: 'person-1', email: 'p@polygon.technology', name: 'Pat' },
      { issuer: ISSUER, subject: 'person-1', email: 'p@polygon.technology', name: 'Pat', serviceAccount: true },
      { issuer: ISSUER, subject: 'service-claude', email: 'claude-service@polygon.technology', name: 'Claude' },
      { issuer: ISSUER, subject: 'service-claude', email: 'claude-service@polygon.technology', name: 'Claude', serviceAccount: true },
    ]) {
      // The seeded service row is refused earlier still: its id is in the service-account id space.
      await expect(provision({ principal: p, key: keySpec(t) })).rejects.toThrow(/existing account|service-account id space/);
    }
    expect(await db.select().from(apiTokens)).toEqual([]);

    // One it created: repeatable in the same form only, with the same email and name.
    const svc = { issuer: ISSUER, subject: 'svc-bot', email: 'bot@polygon.technology', name: 'Bot', serviceAccount: true };
    await expect(provision({ principal: svc })).resolves.toMatchObject({ changed: true });
    await expect(provision({ principal: svc })).resolves.toMatchObject({ changed: false });
    await expect(provision({ principal: { ...svc, serviceAccount: undefined } })).rejects.toThrow(/existing account/);
    await expect(provision({ principal: { ...svc, name: 'Other' } })).rejects.toThrow(/another email or name/);
    const [bot] = await db.select().from(users).where(eq(users.id, 'svc-bot'));
    expect([bot!.email, bot!.displayName]).toEqual(['bot@polygon.technology', 'Bot']);
  });

  it('refuses a subject in the service-account id space, in either form', async () => {
    for (const serviceAccount of [false, true]) {
      await expect(
        provision({ principal: { ...principal, subject: 'service-glean', serviceAccount } }),
      ).rejects.toThrow(/service-account id space/);
    }
    expect(await db.select().from(users).where(eq(users.id, 'service-glean'))).toEqual([]);
  });

  it('flags a principal named as a service account, and only that one', async () => {
    await provision({ principal });
    await provision({ principal: { issuer: ISSUER, subject: 'svc-bot', email: 'bot@polygon.technology', name: 'Bot', serviceAccount: true } });
    const rows = await db.select().from(users).where(inArray(users.id, ['alice-sub-1', 'svc-bot']));
    expect(
      rows.map((r) => [r.id, r.isServiceAccount, r.provisionedAs]).sort(),
    ).toEqual([
      ['alice-sub-1', false, 'person'],
      ['svc-bot', true, 'service'],
    ]);
    // A mistyped marker must not read as true.
    await expect(
      provision({ principal: { ...principal, subject: 'typo', serviceAccount: 'false' as unknown as boolean } }),
    ).rejects.toThrow(/serviceAccount/);
  });

  it('refuses full access for a service account in every form, and leaves nothing behind', async () => {
    const t = generateToken();
    const svc = { issuer: ISSUER, subject: 'svc-bot', email: 'bot@polygon.technology', name: 'Bot', serviceAccount: true };
    await expect(provision({ principal: svc, key: { ...keySpec(t), scopes: 'full' } })).rejects.toThrow(/full access/);
    await expect(
      provision({ principal: svc, key: { ...keySpec(t), scopes: [...CONSENT_SCOPES] } }),
    ).rejects.toThrow(/full access/);
    expect(await db.select().from(users).where(eq(users.id, 'svc-bot'))).toEqual([]);
    await expect(provision({ principal: svc, key: { ...keySpec(t), scopes: ['read'] } })).resolves.toMatchObject({ changed: true });
  });

  it('refuses full access for a principal it made as a person once that row is flagged', async () => {
    const t = generateToken();
    await provision({ principal });
    await db.update(users).set({ isServiceAccount: true }).where(eq(users.id, 'alice-sub-1'));
    await expect(provision({ principal, key: { ...keySpec(t), scopes: 'full' } })).rejects.toThrow(/full access/);
    expect(await db.select().from(apiTokens)).toEqual([]);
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

  it('refuses a principal that predates it; that principal signs in and keeps its documents', async () => {
    await db.insert(users).values({ id: 'proxy:u_abc', email: 'old@polygon.technology', displayName: 'Old' });
    const docId = uuidv7();
    await db.insert(documents).values({ id: docId, title: 'Mine', uploaderId: 'proxy:u_abc', visibility: 'org' });
    await db.insert(versions).values({ id: uuidv7(), documentId: docId, versionNumber: 1, storageKey: 'k', sizeBytes: 1 });

    await expect(
      provision({ principal: { issuer: ISSUER, subject: 'proxy:u_abc', email: 'old@polygon.technology', name: 'Old' } }),
    ).rejects.toThrow(/existing account/);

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

describe('provision refuses a spec that is not the documented shape', () => {
  const sha256 = 'a'.repeat(64);
  const key = { sha256, prefix: 'pfx', label: 'Agent platform', scopes: ['read'] };
  const cases: [name: string, spec: unknown, message: string][] = [
    ['a null spec', null, 'principal needs email and name'],
    ['a spec without a principal', {}, 'principal needs email and name'],
    ['a principal without a name', { principal: { ...principal, name: undefined } }, 'principal needs email and name'],
    ['a principal without an issuer', { principal: { ...principal, issuer: '' } }, 'principal needs issuer and subject'],
    [
      'a missing email before a bad key, in provision\'s order',
      { principal: { ...principal, email: '' }, key: { ...key, sha256: 'x' } },
      'principal needs email and name',
    ],
    ['a key that is not an object', { principal, key: 0 }, 'key.sha256 must be 64 lowercase hex characters'],
    ['an upper-case sha256', { principal, key: { ...key, sha256: 'A'.repeat(64) } }, 'key.sha256 must be 64 lowercase hex characters'],
    ['an empty prefix', { principal, key: { ...key, prefix: '' } }, 'key.prefix is required'],
    ['a label that is not text', { principal, key: { ...key, label: 7 } }, 'key.label is required'],
    ['a label empty once sanitized', { principal, key: { ...key, label: '   ' } }, 'key.label is required'],
    ['an unknown scope', { principal, key: { ...key, scopes: ['read', 'admin'] } }, "key.scopes must be bundle names or 'full'"],
    ['no scopes', { principal, key: { ...key, scopes: [] } }, "key.scopes must be bundle names or 'full'"],
    ['a numeric expiry', { principal, key: { ...key, expiresAt: 1_900_000_000_000 } }, 'key.expiresAt is not a date'],
    ['an expiry that is not a date', { principal, key: { ...key, expiresAt: 'soon' } }, 'key.expiresAt is not a date'],
  ];

  for (const [name, spec, message] of cases) {
    it(`refuses ${name}`, async () => {
      await expect(provision(spec)).rejects.toThrow(new Error(message));
    });
  }
});
