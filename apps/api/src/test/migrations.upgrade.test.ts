import type { LegacyCredentials, LegacyUploader, UpgradedCredentials, UpgradedDatabase } from '@primer/db/testing';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readDocuments, seedApiTokenRow, upgradeCredentials } from '@primer/db/testing';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
// The upgrade of a database that already holds credentials, from master's last
// migration to this branch's, seen by the app: every credential master minted
// still authenticates and acts with its cutover scopes. The migration's own
// rows are asserted in packages/db (test/migrations.upgrade.test.ts); here
// upgradeCredentials runs the same upgrade once, on a scratch database, and
// each test copies the upgraded rows into the test database.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { z } from 'zod';

import type { AppVariables } from '../app.ts';

import { createApp } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { generateAccessToken, generateRefreshToken } from '../auth/oauth/tokens.ts';
import { generateToken } from '../auth/tokens.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { getTestDatabase } from '../testing/database.ts';
import { testAppDeps } from './appDeps.ts';

const ISSUER = 'http://localhost:5173';

// The cutover table (spec "Cutover"), as the credentials must resolve after it:
// unscoped keys people created get all five bundles; old device-login keys and
// OAuth grants get the default bundle (read, write, share); scoped keys and
// service tokens keep their scopes, plus documents:create_org where they could
// create documents (master created them org-visible). An unscoped token of a
// service account gets every scope too (spec D11).
const ALL_FIVE = [
  'documents:read', 'users:read',
  'documents:write', 'comments:write', 'events:write', 'folders:write',
  'collaborators:manage', 'documents:publish', 'documents:create_org',
  'documents:share_external',
  'documents:delete',
];
const DEFAULT_BUNDLE = [
  'documents:read', 'users:read',
  'documents:write', 'comments:write', 'events:write', 'folders:write',
  'collaborators:manage', 'documents:publish', 'documents:create_org',
];
const CREATES_ORG = 'documents:create_org';
const sorted = (xs: readonly string[]) => [...xs].sort();
const DEFAULT_SCOPE_STRING = 'read write share';

const tmp = mkdtempSync(join(tmpdir(), 'primer-upgrade-'));

const pat = generateToken();
const deviceKey = generateToken();
const paddKey = generateToken();
const serviceKey = generateToken();
const readerKey = generateToken();
const gleanWriterKey = generateToken();
const gleanReaderKey = generateToken();
const gleanUnscopedKey = generateToken();
const access = generateAccessToken();
const refresh = generateRefreshToken();

const key = (minted: { tokenHash: string; tokenPrefix: string }) => ({
  id: uuidv7(),
  tokenHash: minted.tokenHash,
  tokenPrefix: minted.tokenPrefix,
});
const documents: Record<LegacyUploader, string> = {
  'mock-user-1': uuidv7(),
  'padd-user': uuidv7(),
  'service-claude': uuidv7(),
  'service-glean': uuidv7(),
  'oauth-user': uuidv7(),
};
const credentials: LegacyCredentials = {
  keys: {
    pat: key(pat),
    deviceKey: key(deviceKey),
    padd: key(paddKey),
    service: key(serviceKey),
    reader: key(readerKey),
    gleanWriter: key(gleanWriterKey),
    gleanReader: key(gleanReaderKey),
    gleanUnscoped: key(gleanUnscopedKey),
  },
  oauth: {
    clientRowId: uuidv7(),
    consentId: uuidv7(),
    access: { id: uuidv7(), tokenHash: access.tokenHash },
    refresh: { id: uuidv7(), familyId: uuidv7(), tokenHash: refresh.tokenHash },
  },
  documents,
};

let upgraded: UpgradedDatabase | undefined;

/** Seeds the test database with the upgraded rows; the setup empties it before every test. */
async function seedUpgraded(): Promise<UpgradedCredentials> {
  if (!upgraded) throw new Error('the upgraded scratch database is not ready');
  await upgraded.seed();
  return upgraded;
}

function app() {
  return createApp(testAppDeps({
    storage: new FilesystemStorage(tmp),
    notifier: new NoopNotifier(),
    userResolver: composeResolvers(makeOAuthBearerResolver({ db: getTestDatabase() }), makeBearerResolver({ db: getTestDatabase() })),
    authBaseUrl: ISSUER,
  }));
}

/** The scopes a bearer resolves with. */
async function resolvedScopes(token: string): Promise<string[] | null> {
  const probe = new Hono<{ Variables: AppVariables }>();
  const resolver = composeResolvers(makeOAuthBearerResolver({ db: getTestDatabase() }), makeBearerResolver({ db: getTestDatabase() }));
  probe.get('/', async (c) => {
    const user = await resolver(c);
    return c.json(user ? [...(c.get('tokenScopes') ?? [])] : null);
  });
  const res = await probe.request('/', { headers: { authorization: `Bearer ${token}` } });
  return z.array(z.string()).nullable().parse(await res.json());
}

/** resolvedScopes, sorted, for a token that must resolve. */
async function resolvedSorted(token: string): Promise<string[]> {
  return sorted((await resolvedScopes(token)) ?? []);
}

// The upgrade runs once for the file, as it is the slow part. Hook timeouts are
// explicit: measured worst cases were 0.4 s (beforeAll) and 8.2 s (afterAll,
// dropping the scratch database while the whole suite runs), against vitest's
// 10 s default that the afterAll came within 2 s of.
beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  upgraded = await upgradeCredentials({ url, credentials });
}, 20_000);

afterAll(async () => {
  await upgraded?.drop();
  rmSync(tmp, { recursive: true, force: true });
}, 30_000);

describe('upgrading a database that already holds credentials', () => {
  it('every existing credential authenticates with its cutover scopes', async () => {
    const { legacyScopes } = await seedUpgraded();
    const { padd: PADD, service: SERVICE, reader: READER, gleanWriter: GLEAN_WRITER } = legacyScopes;
    expect(await resolvedSorted(pat.token)).toEqual(sorted(ALL_FIVE));
    expect(await resolvedSorted(deviceKey.token)).toEqual(sorted(DEFAULT_BUNDLE));
    expect(await resolvedSorted(paddKey.token)).toEqual(sorted([...PADD, CREATES_ORG]));
    expect(await resolvedSorted(serviceKey.token)).toEqual(sorted([...SERVICE, CREATES_ORG]));
    expect(await resolvedSorted(readerKey.token)).toEqual(sorted(READER));
    expect(await resolvedSorted(gleanWriterKey.token)).toEqual(sorted([...GLEAN_WRITER, CREATES_ORG]));
    expect(await resolvedSorted(gleanReaderKey.token)).toEqual(sorted(READER));
    expect(await resolvedSorted(gleanUnscopedKey.token)).toEqual(sorted(ALL_FIVE));
    expect(await resolvedSorted(access.token)).toEqual(sorted(DEFAULT_BUNDLE));

    const a = app();
    const tokens: Record<string, string> = {
      'mock-user-1': pat.token,
      'padd-user': paddKey.token,
      'service-claude': serviceKey.token,
      'service-glean': gleanWriterKey.token,
      'oauth-user': access.token,
    };
    for (const [uploader, docId] of Object.entries(documents)) {
      const res = await a.request(`/api/documents/${docId}`, { headers: { authorization: `Bearer ${tokens[uploader]}` } });
      expect({ uploader, status: res.status }).toEqual({ uploader, status: 200 });
      expect(await res.json()).toHaveProperty('myRole', 'owner');
    }
  });

  it('an upgraded scoped key still creates org documents, and still cannot widen one', async () => {
    await seedUpgraded();
    const a = app();
    const headers = { authorization: `Bearer ${paddKey.token}` };
    const fd = new FormData();
    fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
    fd.append('title', 'Created');
    fd.append('visibility', 'org');
    const created = await a.request('/api/upload', { method: 'POST', headers, body: fd });
    expect(created.status).toBe(200);
    const { documentId } = z.object({ documentId: z.string() }).parse(await created.json());
    const [doc] = await readDocuments({ database: getTestDatabase(), id: documentId });
    expect(doc.visibility).toBe('org');

    const narrowed = await a.request(`/api/documents/${documentId}`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(narrowed.status).toBe(200);
    const widened = await a.request(`/api/documents/${documentId}`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'org' }),
    });
    expect(widened.status).toBe(403);
  });

  it('a pre-cutover refresh token rotates and keeps the default bundle', async () => {
    const { clientId } = await seedUpgraded();
    const a = app();
    const res = await a.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh.token, client_id: clientId }).toString(),
    });
    expect(res.status).toBe(200);
    const body = z.object({ access_token: z.string(), scope: z.string() }).parse(await res.json());
    expect(body.scope).toBe(DEFAULT_SCOPE_STRING);

    const bearer = { authorization: `Bearer ${body.access_token}` };
    expect((await a.request('/api/me', { headers: bearer })).status).toBe(200);
    const mcp = await a.request('/mcp', {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.status).toBe(200);
  });

  it('refuses a stored scope list that is empty or unrecognised', async () => {
    await seedUpgraded();
    for (const scopes of [[], ['bogus']]) {
      const k = generateToken();
      await seedApiTokenRow({
        database: getTestDatabase(),
        id: uuidv7(),
        userId: 'mock-user-1',
        name: 'broken',
        tokenHash: k.tokenHash,
        tokenPrefix: k.tokenPrefix,
        scopes,
      });
      expect(await resolvedScopes(k.token)).toBeNull();
    }
  });
});
