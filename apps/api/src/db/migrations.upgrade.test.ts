// The upgrade of a database that already holds data: master's last migration
// (0014) with a document, two versions, a thread with a reply and a PAT, then
// every later migration. Runs on a scratch database, so the shared test
// database is untouched.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createApp } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { generateToken } from '../auth/tokens.ts';
import { sql as testSql } from './client.ts';

const MASTER_LAST_MIGRATION = '0014_api_token_scopes';
const SCRATCH_DB = 'primer_upgrade_scratch';
const drizzleDir = resolve(import.meta.dirname, '../../drizzle');

const testUrl = new URL(process.env.DATABASE_URL!);
const scratchUrl = new URL(testUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;

let scratch: ReturnType<typeof postgres>;
const tmp = mkdtempSync(join(tmpdir(), 'primer-upgrade-'));

const ids = {
  doc: uuidv7(),
  v1: uuidv7(),
  v2: uuidv7(),
  thread: uuidv7(),
  comment: uuidv7(),
  reply: uuidv7(),
  token: uuidv7(),
  serviceToken: uuidv7(),
};
const pat = generateToken();
const servicePat = generateToken();
const anchor = { type: 'text-range', selectorText: 'launch', prefix: 'The ', suffix: ' date', containerPath: 'body' };

async function migrateTo(client: ReturnType<typeof postgres>, folder: string) {
  await migrate(drizzle(client), { migrationsFolder: folder });
}

beforeAll(async () => {
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  await testSql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
  scratch = postgres(scratchUrl.toString(), { max: 1 });

  // A copy of the migrations folder that stops at master's last migration.
  const oldFolder = join(tmp, 'drizzle-0014');
  cpSync(drizzleDir, oldFolder, { recursive: true });
  const journalPath = join(oldFolder, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
  const stop = journal.entries.findIndex((e) => e.tag === MASTER_LAST_MIGRATION);
  expect(stop).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, stop + 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrateTo(scratch, oldFolder);

  // Data as master's binary leaves it.
  await scratch`INSERT INTO users (id, email, display_name) VALUES ('service-claude', 'svc@example.com', 'Claude')
                ON CONFLICT (id) DO NOTHING`;
  await scratch`INSERT INTO documents (id, title, uploader_id) VALUES (${ids.doc}, 'Plan', 'mock-user-1')`;
  await scratch`INSERT INTO versions (id, document_id, version_number, storage_key, size_bytes)
                VALUES (${ids.v1}, ${ids.doc}, 1, 'v1/a.html', 5), (${ids.v2}, ${ids.doc}, 2, 'v1/b.html', 5)`;
  await scratch`INSERT INTO threads (id, version_id, anchor) VALUES (${ids.thread}, ${ids.v1}, ${JSON.stringify(anchor)}::jsonb)`;
  await scratch`INSERT INTO comments (id, thread_id, author_id, body)
                VALUES (${ids.comment}, ${ids.thread}, 'mock-user-1', 'Confirmed?'),
                       (${ids.reply}, ${ids.thread}, 'mock-user-1', 'Yes')`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
                VALUES (${ids.token}, 'mock-user-1', 'laptop', ${pat.tokenHash}, ${pat.tokenPrefix}, ${['documents:read']})`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix)
                VALUES (${ids.serviceToken}, 'service-claude', 'shared', ${servicePat.tokenHash}, ${servicePat.tokenPrefix})`;

  await migrateTo(scratch, drizzleDir); // the upgrade under test
});

afterAll(async () => {
  await scratch?.end({ timeout: 5 });
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  rmSync(tmp, { recursive: true, force: true });
});

describe('upgrading a database that already has threads and tokens', () => {
  it('gives every thread a document and a placement on its original version', async () => {
    const [thread] = await scratch`SELECT document_id, version_id, anchor FROM threads WHERE id = ${ids.thread}`;
    expect(thread.document_id).toBe(ids.doc);
    expect(thread.version_id).toBe(ids.v1);

    const placements = await scratch`SELECT version_id, anchor FROM thread_placements WHERE thread_id = ${ids.thread}`;
    expect(placements).toHaveLength(1);
    expect(placements[0].version_id).toBe(ids.v1);
    expect(placements[0].anchor).toEqual(anchor);

    // The old comments are still on the thread, so they still render on v1.
    const comments = await scratch`SELECT id FROM comments WHERE thread_id = ${ids.thread} ORDER BY created_at, id`;
    expect(comments.map((c) => c.id).sort()).toEqual([ids.comment, ids.reply].sort());
  });

  it('keeps a PAT minted before agent identities signed in as the same person', async () => {
    const [user] = await scratch`SELECT kind, via_user_id FROM users WHERE id = 'mock-user-1'`;
    expect(user).toMatchObject({ kind: 'person', via_user_id: null });
    const [token] = await scratch`SELECT scopes, revoked_at FROM api_tokens WHERE id = ${ids.token}`;
    expect(token.revoked_at).toBeNull();
    expect(token.scopes).toEqual(['documents:read']);

    // The same rows in the database the app runs against: the bearer resolver
    // finds the token and resolves the person with their scopes.
    await testSql`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
                  VALUES (${ids.token}, 'mock-user-1', 'laptop', ${pat.tokenHash}, ${pat.tokenPrefix}, ${['documents:read']})`;
    try {
      const app = createApp({
        storage: new FilesystemStorage(tmp),
        notifier: new NoopNotifier(),
        userResolver: composeResolvers(makeBearerResolver()),
      });
      const res = await app.request('/api/me', { headers: { authorization: `Bearer ${pat.token}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: 'mock-user-1', kind: 'person' });
    } finally {
      await testSql`DELETE FROM api_tokens WHERE id = ${ids.token}`;
    }
  });

  it('revokes the shared service-claude tokens, by design, and makes it an agent', async () => {
    const [svc] = await scratch`SELECT kind FROM users WHERE id = 'service-claude'`;
    expect(svc.kind).toBe('agent');
    const [token] = await scratch`SELECT revoked_at FROM api_tokens WHERE id = ${ids.serviceToken}`;
    expect(token.revoked_at).not.toBeNull();
  });
});
