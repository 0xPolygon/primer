// The upgrade of a database that already holds data: master's last migration
// (0014) with every kind of credential master minted and a document with a
// thread across two versions, then the identity migration, then the rest. Runs on a scratch database, so the shared test database is
// untouched; app-level checks copy the migrated rows into the test database.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { LEGACY_FULL_ACCESS, expandConsent } from '@polygonlabs/primer-api-types';
import { createApp, type AppVariables } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { generateToken } from '../auth/tokens.ts';
import { generateAccessToken, generateRefreshToken } from '../auth/oauth/tokens.ts';
import { sql as testSql } from './client.ts';

const MASTER_LAST_MIGRATION = '0014_api_token_scopes';
const drizzleDir = resolve(import.meta.dirname, '../../drizzle');
const ISSUER = 'http://localhost:5173';

// Per test database, so parallel lanes with their own DATABASE_URL_TEST never share it.
const testUrl = new URL(process.env.DATABASE_URL!);
const SCRATCH_DB = `${testUrl.pathname.slice(1)}_upgrade_scratch`;
const scratchUrl = new URL(testUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;

// What 0015 must produce, as literals: the SQL backfill and the read path
// (normalizeStoredScopes) both have to match them.
const LEGACY_KEY = [
  'documents:read', 'documents:write', 'comments:write', 'events:write', 'collaborators:manage',
  'users:read', 'documents:publish', 'documents:share_external', 'documents:delete',
];
const D15 = [
  'documents:read', 'documents:write', 'comments:write', 'events:write', 'collaborators:manage',
  'users:read', 'documents:publish',
];
const PADD = ['documents:read', 'documents:write', 'events:write', 'collaborators:manage', 'users:read'];
const sorted = (xs: readonly string[]) => [...xs].sort();

let scratch: ReturnType<typeof postgres>;
const tmp = mkdtempSync(join(tmpdir(), 'primer-upgrade-'));

const ids = {
  pat: uuidv7(),
  padd: uuidv7(),
  service: uuidv7(),
  clientRow: uuidv7(),
  consent: uuidv7(),
  access: uuidv7(),
  refresh: uuidv7(),
  family: uuidv7(),
  plan: uuidv7(),
  v1: uuidv7(),
  v2: uuidv7(),
  thread: uuidv7(),
  comment: uuidv7(),
  reply: uuidv7(),
  docs: { 'mock-user-1': uuidv7(), 'padd-user': uuidv7(), 'service-claude': uuidv7(), 'oauth-user': uuidv7() } as Record<string, string>,
};
const CLIENT_ID = 'upgrade-client';
const pat = generateToken();
const paddKey = generateToken();
const serviceKey = generateToken();
const access = generateAccessToken();
const refresh = generateRefreshToken();
const anchor = { type: 'text-range', selectorText: 'launch', prefix: 'The ', suffix: ' date', containerPath: 'body' };

/** A copy of the migrations folder that stops at `tag`. */
function truncatedFolder(tag: string): string {
  const folder = join(tmp, `drizzle-${tag}`);
  cpSync(drizzleDir, folder, { recursive: true });
  const journalPath = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
  const stop = journal.entries.findIndex((e) => e.tag === tag);
  expect(stop).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, stop + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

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
  return createApp({
    storage: new FilesystemStorage(tmp),
    notifier: new NoopNotifier(),
    userResolver: composeResolvers(makeOAuthBearerResolver(), makeBearerResolver()),
    authBaseUrl: ISSUER,
  });
}

/** The scopes a bearer resolves with. */
async function resolvedScopes(token: string): Promise<string[]> {
  const probe = new Hono<{ Variables: AppVariables }>();
  const resolver = composeResolvers(makeOAuthBearerResolver(), makeBearerResolver());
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

  await migrateTo(scratch, truncatedFolder(MASTER_LAST_MIGRATION));

  // Credentials as master's binary leaves them.
  await scratch`INSERT INTO users (id, email, display_name) VALUES
                ('service-claude', 'svc@example.com', 'Claude'),
                ('padd-user', 'padd@example.com', 'Padd'),
                ('oauth-user', 'oauth@example.com', 'OAuth')
                ON CONFLICT (id) DO NOTHING`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix) VALUES
                (${ids.pat}, 'mock-user-1', 'device: laptop', ${pat.tokenHash}, ${pat.tokenPrefix})`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes) VALUES
                (${ids.padd}, 'padd-user', 'padd', ${paddKey.tokenHash}, ${paddKey.tokenPrefix}, ${PADD}),
                (${ids.service}, 'service-claude', 'claude tag', ${serviceKey.tokenHash}, ${serviceKey.tokenPrefix},
                 ${['documents:read', 'documents:write']})`;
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

  await scratch`INSERT INTO documents (id, title, uploader_id) VALUES (${ids.plan}, 'Threads', 'mock-user-1')`;
  await scratch`INSERT INTO versions (id, document_id, version_number, storage_key, size_bytes)
                VALUES (${ids.v1}, ${ids.plan}, 1, 'v1/a.html', 5), (${ids.v2}, ${ids.plan}, 2, 'v1/b.html', 5)`;
  await scratch`INSERT INTO threads (id, version_id, anchor) VALUES (${ids.thread}, ${ids.v1}, ${JSON.stringify(anchor)}::jsonb)`;
  await scratch`INSERT INTO comments (id, thread_id, author_id, body)
                VALUES (${ids.comment}, ${ids.thread}, 'mock-user-1', 'Confirmed?'),
                       (${ids.reply}, ${ids.thread}, 'mock-user-1', 'Yes')`;

  // The upgrade under test, in the order the stack deploys: the identity
  // migration first, then the later ones.
  await migrateTo(scratch, truncatedFolder('0015_identity_authorizations'));
  await migrateTo(scratch, drizzleDir);
});

afterAll(async () => {
  await scratch?.end({ timeout: 5 });
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  rmSync(tmp, { recursive: true, force: true });
});

describe('upgrading a database that already has threads', () => {
  it('gives every thread a document and a placement on its original version', async () => {
    const [thread] = await scratch`SELECT document_id, version_id, anchor FROM threads WHERE id = ${ids.thread}`;
    expect(thread.document_id).toBe(ids.plan);
    expect(thread.version_id).toBe(ids.v1);

    const placements = await scratch`SELECT version_id, anchor FROM thread_placements WHERE thread_id = ${ids.thread}`;
    expect(placements).toHaveLength(1);
    expect(placements[0].version_id).toBe(ids.v1);
    expect(placements[0].anchor).toEqual(anchor);

    // The old comments are still on the thread, so they still render on v1.
    const comments = await scratch`SELECT id FROM comments WHERE thread_id = ${ids.thread} ORDER BY created_at, id`;
    expect(comments.map((c) => c.id).sort()).toEqual([ids.comment, ids.reply].sort());
  });
});

describe('upgrading a database that already holds credentials', () => {
  it('no credential widens beyond D15', async () => {
    expect(sorted(LEGACY_KEY)).toEqual(sorted(LEGACY_FULL_ACCESS));
    expect(sorted(D15)).toEqual(sorted(expandConsent('read write share')!));

    const keys = await scratch`SELECT id, scopes FROM api_tokens`;
    const scopesOf = (id: string) => sorted(keys.find((k) => k.id === id)!.scopes);
    expect(scopesOf(ids.pat)).toEqual(sorted(LEGACY_KEY));
    expect(scopesOf(ids.padd)).toEqual(sorted([...PADD, 'documents:publish']));
    expect(scopesOf(ids.service)).toEqual(sorted(['documents:read', 'documents:write', 'documents:publish']));

    const [grant] = await scratch`SELECT scopes, label, resource_path FROM oauth_consents WHERE id = ${ids.consent}`;
    expect(sorted(grant.scopes)).toEqual(sorted(D15));
    expect(grant).toMatchObject({ label: 'Claude', resource_path: '/mcp' });
    const [refreshRow] = await scratch`SELECT grant_id FROM oauth_refresh_tokens WHERE id = ${ids.refresh}`;
    expect(refreshRow.grant_id).toBe(ids.consent);

    const [{ n }] = await scratch`
      SELECT (SELECT count(*) FROM api_tokens WHERE 'decide' = ANY(scopes))
           + (SELECT count(*) FROM oauth_consents WHERE scopes ? 'decide') AS n`;
    expect(Number(n)).toBe(0);
  });

  it('no document stranded', async () => {
    await copyMigratedRows();
    const a = app();
    const tokens: Record<string, string> = {
      'mock-user-1': pat.token,
      'padd-user': paddKey.token,
      'service-claude': serviceKey.token,
      'oauth-user': access.token,
    };
    for (const [uploader, docId] of Object.entries(ids.docs)) {
      const res = await a.request(`/api/documents/${docId}`, { headers: { authorization: `Bearer ${tokens[uploader]}` } });
      expect({ uploader, status: res.status }).toEqual({ uploader, status: 200 });
      expect(((await res.json()) as { myRole: string }).myRole).toBe('owner');
    }
  });

  it('pre-cutover refresh still works', async () => {
    await copyMigratedRows();
    const a = app();
    const res = await a.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh.token, client_id: CLIENT_ID }).toString(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; scope: string };
    expect(body.scope).toBe('read write share');

    const bearer = { authorization: `Bearer ${body.access_token}` };
    expect((await a.request('/api/me', { headers: bearer })).status).toBe(200);
    const mcp = await a.request('/mcp', {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.status).toBe(200);
  });

  it('rows written by an old replica after the migration', async () => {
    await copyMigratedRows();
    const oldKey = generateToken();
    await testSql`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
                  VALUES (${uuidv7()}, 'mock-user-1', 'old replica', ${oldKey.tokenHash}, ${oldKey.tokenPrefix}, NULL)`;
    expect(sorted(await resolvedScopes(oldKey.token))).toEqual(sorted(LEGACY_KEY));

    // A token under the grant, then an old replica's consent upsert.
    const token = generateAccessToken();
    await testSql`INSERT INTO oauth_access_tokens (id, token_hash, user_id, client_id, scopes, grant_id, expires_at)
                  VALUES (${uuidv7()}, ${token.tokenHash}, 'oauth-user', ${CLIENT_ID}, ${JSON.stringify(D15)}::jsonb,
                          ${ids.consent}, now() + interval '1 hour')`;
    await testSql`UPDATE oauth_consents SET scopes = '["primer"]'::jsonb WHERE id = ${ids.consent}`;
    expect(sorted(await resolvedScopes(token.token))).toEqual(sorted(D15));
  });

  it('re-running 0015 changes nothing', async () => {
    // A key narrowed after the cutover (write without publish) and a grant
    // narrowed to read must stay as they are.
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
    });
    const before = await snapshot();
    const file = readFileSync(join(drizzleDir, '0015_identity_authorizations.sql'), 'utf8');
    for (const stmt of file.split('--> statement-breakpoint')) {
      if (stmt.trim()) await scratch.unsafe(stmt);
    }
    expect(await snapshot()).toEqual(before);
  });
});
