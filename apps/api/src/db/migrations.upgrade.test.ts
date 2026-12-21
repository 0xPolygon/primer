import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Hono } from 'hono';
import postgres from 'postgres';
import { v7 as uuidv7 } from 'uuid';
// The upgrade of a database that already holds credentials: master's last
// migration (0015_service_accounts) with every kind of credential master
// minted, then every later migration. Runs on a scratch database, so the shared test database is
// untouched; app-level checks copy the migrated rows into the test database.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';

import { FULL_ACCESS } from '@polygonlabs/primer-api-types';

import type {AppVariables} from '../app.ts';

import { createApp  } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { generateAccessToken, generateRefreshToken } from '../auth/oauth/tokens.ts';
import { generateToken } from '../auth/tokens.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { getTestDatabase } from '../testing/database.ts';
import { sql as testSql } from './client.ts';

const MASTER_LAST_MIGRATION = '0015_service_accounts';
const drizzleDir = resolve(import.meta.dirname, '../../../../packages/db/drizzle');
const ISSUER = 'http://localhost:5173';

// Per test database, so parallel lanes with their own DATABASE_URL_TEST never share it.
const testUrl = new URL(process.env.DATABASE_URL!);
const SCRATCH_DB = `${testUrl.pathname.slice(1)}_upgrade_scratch`;
const scratchUrl = new URL(testUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;

// The cutover table (spec "Cutover"), as literals the SQL backfill must match:
// unscoped keys people created get all five bundles; old device-login keys and
// OAuth grants get the default bundle (read, write, share); scoped keys and
// service tokens keep their scopes, plus documents:create_org where they could
// create documents (master created them org-visible). An unscoped token of a
// service account gets every scope too: the cutover does not look at the flag,
// and each such key is fixed by hand after the migration (spec D11).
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
const PADD = ['documents:read', 'documents:write', 'events:write', 'collaborators:manage', 'users:read'];
const SERVICE = ['documents:read', 'documents:write'];
const READER = ['documents:read'];
// A service account an admin created through /api/service-accounts: id service-<slug>.
const GLEAN_WRITER = ['documents:read', 'documents:write', 'comments:write'];
const CREATES_ORG = 'documents:create_org';
const sorted = (xs: readonly string[]) => [...xs].sort();
const DEFAULT_SCOPE_STRING = 'read write share';

let scratch: ReturnType<typeof postgres>;
const tmp = mkdtempSync(join(tmpdir(), 'primer-upgrade-'));

const ids = {
  pat: uuidv7(),
  deviceKey: uuidv7(),
  padd: uuidv7(),
  service: uuidv7(),
  reader: uuidv7(),
  gleanWriter: uuidv7(),
  gleanReader: uuidv7(),
  gleanUnscoped: uuidv7(),
  clientRow: uuidv7(),
  consent: uuidv7(),
  access: uuidv7(),
  refresh: uuidv7(),
  family: uuidv7(),
  docs: {
    'mock-user-1': uuidv7(),
    'padd-user': uuidv7(),
    'service-claude': uuidv7(),
    'service-glean': uuidv7(),
    'oauth-user': uuidv7(),
  } as Record<string, string>,
};
const CLIENT_ID = 'upgrade-client';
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

async function migrateTo(client: ReturnType<typeof postgres>, folder: string) {
  await migrate(drizzle(client), { migrationsFolder: folder });
}

const COPIED = ['users', 'oauth_clients', 'oauth_consents', 'oauth_access_tokens', 'oauth_refresh_tokens', 'api_tokens', 'documents', 'versions'];

/** Copies the migrated rows into the test database the app runs against. */
async function copyMigratedRows() {
  for (const table of COPIED) {
    const [{ rows }] = await scratch.unsafe(`SELECT coalesce(json_agg(t), '[]') AS rows FROM ${table} t`);
    await testSql.unsafe(
      `INSERT INTO ${table} SELECT * FROM json_populate_recordset(null::${table}, $1::json) ON CONFLICT DO NOTHING`,
      [JSON.stringify(rows)],
    );
  }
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
async function resolvedScopes(token: string): Promise<string[]> {
  const probe = new Hono<{ Variables: AppVariables }>();
  const resolver = composeResolvers(makeOAuthBearerResolver({ db: getTestDatabase() }), makeBearerResolver({ db: getTestDatabase() }));
  probe.get('/', async (c) => {
    const user = await resolver(c);
    return c.json(user ? [...(c.get('tokenScopes') ?? [])] : null);
  });
  return (await (await probe.request('/', { headers: { authorization: `Bearer ${token}` } })).json()) as string[];
}

beforeAll(async () => {
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  await testSql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
  scratch = postgres(scratchUrl.toString(), { max: 1, onnotice: () => undefined });

  // A copy of the migrations folder that stops at master's last migration.
  const oldFolder = join(tmp, 'drizzle-0015');
  cpSync(drizzleDir, oldFolder, { recursive: true });
  const journalPath = join(oldFolder, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
  const stop = journal.entries.findIndex((e) => e.tag === MASTER_LAST_MIGRATION);
  expect(stop).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, stop + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrateTo(scratch, oldFolder);

  // Credentials as master's binary leaves them.
  await scratch`INSERT INTO users (id, email, display_name) VALUES
                ('service-claude', 'svc@example.com', 'Claude'),
                ('padd-user', 'padd@example.com', 'Padd'),
                ('oauth-user', 'oauth@example.com', 'OAuth')
                ON CONFLICT (id) DO NOTHING`;
  // As POST /api/service-accounts inserts one (routes/serviceAccounts.ts).
  await scratch`INSERT INTO users (id, email, display_name, is_service_account) VALUES
                ('service-glean', 'service-glean@service-accounts.invalid', 'Glean', true)`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix) VALUES
                (${ids.pat}, 'mock-user-1', 'laptop script', ${pat.tokenHash}, ${pat.tokenPrefix})`;
  // master's /api/device gave its keys a 90-day expiry; keys people created had none.
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, expires_at) VALUES
                (${ids.deviceKey}, 'mock-user-1', 'device login', ${deviceKey.tokenHash}, ${deviceKey.tokenPrefix},
                 now() + interval '60 days')`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes) VALUES
                (${ids.padd}, 'padd-user', 'padd', ${paddKey.tokenHash}, ${paddKey.tokenPrefix}, ${PADD}),
                (${ids.service}, 'service-claude', 'claude tag', ${serviceKey.tokenHash}, ${serviceKey.tokenPrefix},
                 ${SERVICE}),
                 (${ids.reader}, 'padd-user', 'reader', ${readerKey.tokenHash}, ${readerKey.tokenPrefix}, ${READER}),
                (${ids.gleanWriter}, 'service-glean', 'glean writer', ${gleanWriterKey.tokenHash}, ${gleanWriterKey.tokenPrefix},
                 ${GLEAN_WRITER}),
                (${ids.gleanReader}, 'service-glean', 'glean reader', ${gleanReaderKey.tokenHash}, ${gleanReaderKey.tokenPrefix},
                 ${READER})`;
  // An admin-minted token from before scopes were required: no scopes, no expiry.
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix) VALUES
                (${ids.gleanUnscoped}, 'service-glean', 'glean legacy', ${gleanUnscopedKey.tokenHash}, ${gleanUnscopedKey.tokenPrefix})`;
  await scratch`INSERT INTO oauth_clients (id, client_id, client_name, redirect_uris, grant_types) VALUES
                (${ids.clientRow}, ${CLIENT_ID}, 'Claude', '["https://claude.ai/api/mcp/auth_callback"]'::jsonb,
                 '["authorization_code","refresh_token"]'::jsonb)`;
  await scratch`INSERT INTO oauth_consents (id, user_id, client_id, scopes) VALUES
                (${ids.consent}, 'oauth-user', ${CLIENT_ID}, '["primer"]'::jsonb)`;
  await scratch`INSERT INTO oauth_access_tokens (id, token_hash, user_id, client_id, scopes, expires_at) VALUES
                (${ids.access}, ${access.tokenHash}, 'oauth-user', ${CLIENT_ID}, '["primer"]'::jsonb, now() + interval '1 hour')`;
  await scratch`INSERT INTO oauth_refresh_tokens (id, family_id, token_hash, user_id, client_id, scopes, expires_at) VALUES
                (${ids.refresh}, ${ids.family}, ${refresh.tokenHash}, 'oauth-user', ${CLIENT_ID}, '["primer"]'::jsonb,
                 now() + interval '30 days')`;
  for (const [uploader, docId] of Object.entries(ids.docs)) {
    await scratch`INSERT INTO documents (id, title, uploader_id) VALUES (${docId}, 'Plan', ${uploader})`;
    await scratch`INSERT INTO versions (id, document_id, version_number, storage_key, size_bytes)
                  VALUES (${uuidv7()}, ${docId}, 1, 'v1/a.html', 5)`;
  }

  await migrateTo(scratch, drizzleDir); // the upgrade under test
});

afterAll(async () => {
  await scratch?.end({ timeout: 5 });
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  rmSync(tmp, { recursive: true, force: true });
});

describe('upgrading a database that already holds credentials', () => {
  it('writes the cutover table: nothing left unscoped, scoped keys keep their scopes', async () => {
    expect(sorted(ALL_FIVE)).toEqual(sorted(FULL_ACCESS));

    const keys = await scratch`SELECT id, scopes FROM api_tokens`;
    const scopesOf = (id: string) => sorted(keys.find((k) => k.id === id)!.scopes);
    expect(scopesOf(ids.pat)).toEqual(sorted(ALL_FIVE));
    expect(scopesOf(ids.deviceKey)).toEqual(sorted(DEFAULT_BUNDLE));
    expect(scopesOf(ids.padd)).toEqual(sorted([...PADD, CREATES_ORG]));
    expect(scopesOf(ids.service)).toEqual(sorted([...SERVICE, CREATES_ORG]));
    expect(scopesOf(ids.reader)).toEqual(sorted(READER));
    expect(scopesOf(ids.gleanWriter)).toEqual(sorted([...GLEAN_WRITER, CREATES_ORG]));
    expect(scopesOf(ids.gleanReader)).toEqual(sorted(READER));
    // The outcome spec D11 states: the backfill gives a service account's unscoped token every scope,
    // and the cutover SQL is frozen; such keys are fixed by hand (re-minted or revoked) after the migration.
    expect(scopesOf(ids.gleanUnscoped)).toEqual(sorted(ALL_FIVE));
    const flagged = await scratch`SELECT id FROM users WHERE is_service_account ORDER BY id`;
    expect(flagged.map((r) => r.id)).toEqual(['service-claude', 'service-glean']);
    const [{ n: unscoped }] = await scratch`SELECT count(*) AS n FROM api_tokens WHERE scopes IS NULL`;
    expect(Number(unscoped)).toBe(0);
    const [cli] = await scratch`SELECT redirect_uris FROM oauth_clients WHERE client_id = 'primer-mcp'`;
    expect(cli.redirect_uris).toEqual(['http://127.0.0.1/callback']);

    const [grant] = await scratch`SELECT scopes, label, resource_path FROM oauth_consents WHERE id = ${ids.consent}`;
    expect(sorted(grant.scopes)).toEqual(sorted(DEFAULT_BUNDLE));
    expect(grant).toMatchObject({ label: 'Claude', resource_path: '/mcp' });
    for (const table of ['oauth_refresh_tokens', 'oauth_access_tokens']) {
      const rows = await scratch.unsafe(`SELECT grant_id, scopes FROM ${table}`);
      expect(rows.map((r) => ({ grant: r.grant_id, scopes: sorted(r.scopes) }))).toEqual([
        { grant: ids.consent, scopes: sorted(DEFAULT_BUNDLE) },
      ]);
    }
  });

  it('every existing credential authenticates with its cutover scopes', async () => {
    await copyMigratedRows();
    expect(sorted(await resolvedScopes(pat.token))).toEqual(sorted(ALL_FIVE));
    expect(sorted(await resolvedScopes(deviceKey.token))).toEqual(sorted(DEFAULT_BUNDLE));
    expect(sorted(await resolvedScopes(paddKey.token))).toEqual(sorted([...PADD, CREATES_ORG]));
    expect(sorted(await resolvedScopes(serviceKey.token))).toEqual(sorted([...SERVICE, CREATES_ORG]));
    expect(sorted(await resolvedScopes(readerKey.token))).toEqual(sorted(READER));
    expect(sorted(await resolvedScopes(gleanWriterKey.token))).toEqual(sorted([...GLEAN_WRITER, CREATES_ORG]));
    expect(sorted(await resolvedScopes(gleanReaderKey.token))).toEqual(sorted(READER));
    expect(sorted(await resolvedScopes(gleanUnscopedKey.token))).toEqual(sorted(ALL_FIVE));
    expect(sorted(await resolvedScopes(access.token))).toEqual(sorted(DEFAULT_BUNDLE));

    const a = app();
    const tokens: Record<string, string> = {
      'mock-user-1': pat.token,
      'padd-user': paddKey.token,
      'service-claude': serviceKey.token,
      'service-glean': gleanWriterKey.token,
      'oauth-user': access.token,
    };
    for (const [uploader, docId] of Object.entries(ids.docs)) {
      const res = await a.request(`/api/documents/${docId}`, { headers: { authorization: `Bearer ${tokens[uploader]}` } });
      expect({ uploader, status: res.status }).toEqual({ uploader, status: 200 });
      expect(((await res.json()) as { myRole: string }).myRole).toBe('owner');
    }
  });

  it('an upgraded scoped key still creates org documents, and still cannot widen one', async () => {
    await copyMigratedRows();
    const a = app();
    const headers = { authorization: `Bearer ${paddKey.token}` };
    const fd = new FormData();
    fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
    fd.append('title', 'Created');
    fd.append('visibility', 'org');
    const created = await a.request('/api/upload', { method: 'POST', headers, body: fd });
    expect(created.status).toBe(200);
    const { documentId } = (await created.json()) as { documentId: string };
    const [doc] = await testSql`SELECT visibility FROM documents WHERE id = ${documentId}`;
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
    await copyMigratedRows();
    const a = app();
    const res = await a.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh.token, client_id: CLIENT_ID }).toString(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; scope: string };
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
    await copyMigratedRows();
    for (const scopes of [[], ['bogus']]) {
      const k = generateToken();
      await testSql`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
                    VALUES (${uuidv7()}, 'mock-user-1', 'broken', ${k.tokenHash}, ${k.tokenPrefix}, ${scopes})`;
      expect(await resolvedScopes(k.token)).toBeNull();
    }
  });

  it('re-running 0016_identity_authorizations changes nothing', async () => {
    // A key and a grant narrowed after the cutover must stay as they are.
    const narrowKey = uuidv7();
    const k = generateToken();
    await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
                  VALUES (${narrowKey}, 'mock-user-1', 'narrow', ${k.tokenHash}, ${k.tokenPrefix}, ${['documents:write']})`;
    await scratch`UPDATE oauth_consents SET scopes = '["documents:read","users:read"]'::jsonb, label = 'mine'
                  WHERE id = ${ids.consent}`;
    const snapshot = async () => ({
      keys: await scratch`SELECT id, scopes FROM api_tokens ORDER BY id`,
      grants: await scratch`SELECT id, scopes, label, resource_path FROM oauth_consents ORDER BY id`,
      refresh: await scratch`SELECT id, grant_id, scopes FROM oauth_refresh_tokens ORDER BY id`,
      access: await scratch`SELECT id, grant_id, scopes FROM oauth_access_tokens ORDER BY id`,
    });
    const before = await snapshot();
    const file = readFileSync(join(drizzleDir, '0016_identity_authorizations.sql'), 'utf8');
    for (const stmt of file.split('--> statement-breakpoint')) {
      if (stmt.trim()) await scratch.unsafe(stmt);
    }
    expect(await snapshot()).toEqual(before);
  });
});
