// A database that ran #193's old chain (threads, originals, then
// 0017_agent_identities, all newer than 0015_identity_authorizations) is
// brought to the identity schema by repairIdentitySchema. Runs on a scratch
// database, so the shared test database is untouched.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { v7 as uuidv7 } from 'uuid';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { generateToken } from '../auth/tokens.ts';
import { sql as testSql } from './client.ts';
import { repairIdentitySchema } from './identityRepair.ts';

const drizzleDir = resolve(import.meta.dirname, '../../drizzle');
const testUrl = new URL(process.env.DATABASE_URL!);
const SCRATCH_DB = `${testUrl.pathname.slice(1)}_repair_scratch`;
const scratchUrl = new URL(testUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;

// #193's 0017 before the identity change.
const OLD_AGENT_IDENTITIES = `ALTER TABLE "users" ADD COLUMN "kind" text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "via_user_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_via_user_id_users_id_fk" FOREIGN KEY ("via_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
UPDATE "users" SET "kind" = 'agent' WHERE "id" = 'service-claude';--> statement-breakpoint
UPDATE "api_tokens" SET "revoked_at" = now() WHERE "user_id" = 'service-claude' AND "revoked_at" IS NULL;`;

// #194's 0020 before live_connections gained grant_id.
const OLD_LIVE_CONNECTIONS = `CREATE TABLE "live_connections" (
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"document_id" uuid NOT NULL REFERENCES "documents"("id") ON DELETE cascade,
	"credential_hash" text DEFAULT '' NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	PRIMARY KEY("user_id","document_id","credential_hash")
);`;

/** #195's 0021 before doc_records, widgets and live_connections gained provenance. */
function oldRichLive(): string {
  return readFileSync(join(drizzleDir, '0021_rich_live.sql'), 'utf8')
    .replaceAll('\t"updated_via" jsonb,\n', '')
    .replace('ALTER TABLE "live_connections" ADD COLUMN "via" jsonb;--> statement-breakpoint\n', '');
}

/** The migrations folder as #193, #194 and #195 shipped it: master's chain, c1's three, c2's three, then c3's. */
function oldChain(dir: string): string {
  const folder = join(dir, 'drizzle-old');
  mkdirSync(join(folder, 'meta'), { recursive: true });
  const journal = JSON.parse(readFileSync(join(drizzleDir, 'meta/_journal.json'), 'utf8')) as {
    entries: { idx: number; when: number; tag: string; version: string; breakpoints: boolean }[];
  };
  const master = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === '0014_api_token_scopes') + 1);
  for (const e of master) copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
  copyFileSync(join(drizzleDir, '0016_threads_across_versions.sql'), join(folder, '0015_threads_across_versions.sql'));
  copyFileSync(join(drizzleDir, '0017_version_originals.sql'), join(folder, '0016_version_originals.sql'));
  writeFileSync(join(folder, '0017_agent_identities.sql'), OLD_AGENT_IDENTITIES);
  const c2 = journal.entries.filter((e) => e.idx >= 18 && e.idx <= 20);
  for (const e of c2.slice(0, 2)) copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
  writeFileSync(join(folder, `${c2[2]!.tag}.sql`), OLD_LIVE_CONNECTIONS);
  const c3 = journal.entries.find((e) => e.tag === '0021_rich_live')!;
  writeFileSync(join(folder, `${c3.tag}.sql`), oldRichLive());
  const entry = (idx: number, when: number, tag: string) => ({ idx, version: '7', when, tag, breakpoints: true });
  writeFileSync(
    join(folder, 'meta/_journal.json'),
    JSON.stringify({
      ...journal,
      entries: [
        ...master,
        entry(15, 1795036339972, '0015_threads_across_versions'),
        entry(16, 1795102543624, '0016_version_originals'),
        entry(17, 1795102939182, '0017_agent_identities'),
        ...c2,
        c3,
      ],
    }),
  );
  return folder;
}

let scratch: ReturnType<typeof postgres>;
const tmp = mkdtempSync(join(tmpdir(), 'primer-repair-'));
const PERSON = 'repair-person';
const AGENT = 'agent_repair';
const ids = { doc: uuidv7(), version: uuidv7(), thread: uuidv7(), comment: uuidv7(), token: uuidv7(), widget: uuidv7() };

beforeAll(async () => {
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  await testSql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
  scratch = postgres(scratchUrl.toString(), { max: 1, onnotice: () => undefined });
  await migrate(drizzle(scratch), { migrationsFolder: oldChain(tmp) });

  // An agent acting for a person, with an unscoped token and a document.
  const key = generateToken();
  await scratch`INSERT INTO users (id, email, display_name) VALUES (${PERSON}, 'p@x.test', 'Pat')`;
  await scratch`INSERT INTO users (id, email, display_name, kind, via_user_id)
                VALUES (${AGENT}, 'a@agents.primer.invalid', 'Researcher', 'agent', ${PERSON})`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix)
                VALUES (${ids.token}, ${AGENT}, 'agent key', ${key.tokenHash}, ${key.tokenPrefix})`;
  await scratch`INSERT INTO documents (id, title, uploader_id, visibility) VALUES (${ids.doc}, 'Notes', ${AGENT}, 'private')`;
  await scratch`INSERT INTO versions (id, document_id, version_number, storage_key, size_bytes)
                VALUES (${ids.version}, ${ids.doc}, 1, 'v1/a.html', 5)`;
  await scratch`INSERT INTO threads (id, document_id, version_id, anchor)
                VALUES (${ids.thread}, ${ids.doc}, ${ids.version}, '{"type":"text-range","selectorText":"x"}'::jsonb)`;
  await scratch`INSERT INTO comments (id, thread_id, author_id, body) VALUES (${ids.comment}, ${ids.thread}, ${AGENT}, 'hi')`;
  await scratch`INSERT INTO doc_records (document_id, collection, record_id, data, updated_by)
                VALUES (${ids.doc}, 'tasks', 'r1', '{}'::jsonb, ${AGENT})`;
  await scratch`INSERT INTO widgets (id, document_id, block_id, updated_by) VALUES (${ids.widget}, ${ids.doc}, 'b1', ${AGENT})`;

  // What migrate.ts does on start: drizzle (nothing newer to apply), then the repair.
  await migrate(drizzle(scratch), { migrationsFolder: drizzleDir });
  await repairIdentitySchema(scratch, drizzleDir);
});

afterAll(async () => {
  await scratch?.end({ timeout: 5 });
  await testSql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB}`);
  rmSync(tmp, { recursive: true, force: true });
});

describe('repairing a database that ran the old agent-identities chain', () => {
  it("folds the agent into its person: documents, comments and its key", async () => {
    const [doc] = await scratch`SELECT uploader_id, created_via FROM documents WHERE id = ${ids.doc}`;
    expect(doc.uploader_id).toBe(PERSON);
    expect(doc.created_via).toMatchObject({ kind: 'api_key', label: 'Researcher', ownAct: false });
    const [comment] = await scratch`SELECT author_id, via FROM comments WHERE id = ${ids.comment}`;
    expect(comment).toMatchObject({ author_id: PERSON, via: { label: 'Researcher' } });
    const [record] = await scratch`SELECT updated_by, updated_via FROM doc_records WHERE document_id = ${ids.doc}`;
    expect(record).toMatchObject({ updated_by: PERSON, updated_via: { label: 'Researcher' } });
    const [widget] = await scratch`SELECT updated_by, updated_via FROM widgets WHERE id = ${ids.widget}`;
    expect(widget).toMatchObject({ updated_by: PERSON, updated_via: { label: 'Researcher' } });

    const [token] = await scratch`SELECT user_id, scopes FROM api_tokens WHERE id = ${ids.token}`;
    expect(token.user_id).toBe(PERSON);
    expect([...token.scopes].sort()).toEqual(
      ['collaborators:manage', 'comments:write', 'documents:publish', 'documents:read', 'documents:write', 'events:write', 'users:read'],
    );
    expect(await scratch`SELECT 1 FROM users WHERE id = ${AGENT}`).toHaveLength(0);
  });

  it('ends on the identity schema, and a second run changes nothing', async () => {
    const columns = async () =>
      (await scratch`SELECT table_name, column_name FROM information_schema.columns
                     WHERE table_schema = current_schema() ORDER BY table_name, column_name`).map(
        (r) => `${r.table_name}.${r.column_name}`,
      );
    const after = await columns();
    expect(after).not.toContain('users.kind');
    expect(after).not.toContain('users.via_user_id');
    expect(after).toContain('oauth_consents.label');
    expect(after).toContain('live_connections.grant_id');
    expect(after).toContain('live_connections.via');
    expect(after).toContain('doc_records.updated_via');
    expect(after).toContain('widgets.updated_via');
    await repairIdentitySchema(scratch, drizzleDir);
    expect(await columns()).toEqual(after);
  });
});
