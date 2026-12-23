import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { z } from 'zod';

// The upgrade of a database that already holds credentials: master's last
// migration (0015_service_accounts) with every kind of credential master
// minted, then every later migration. It runs on a scratch database, so the
// shared test database is untouched. The package's migration test asserts on
// the scratch rows; the one exported fixture copies them into the test
// database for the app's checks. Everything here but that fixture is private
// to the package.

export const MASTER_LAST_MIGRATION = '0015_service_accounts';
export const drizzleDir = resolve(import.meta.dirname, '../../drizzle');
export const CLIENT_ID = 'upgrade-client';

/** The scopes master's binary stored on the scoped keys it minted. */
export const LEGACY_SCOPES = {
  padd: ['documents:read', 'documents:write', 'events:write', 'collaborators:manage', 'users:read'],
  service: ['documents:read', 'documents:write'],
  reader: ['documents:read'],
  // A service account an admin created through /api/service-accounts: id service-<slug>.
  gleanWriter: ['documents:read', 'documents:write', 'comments:write'],
};

/** The users that own one document each in the upgraded database. */
export type LegacyUploader = 'mock-user-1' | 'padd-user' | 'service-claude' | 'service-glean' | 'oauth-user';

export interface LegacyKey {
  id: string;
  tokenHash: string;
  tokenPrefix: string;
}

/** The ids and hashes of every credential the legacy database holds, minted by the caller. */
export interface LegacyCredentials {
  keys: {
    pat: LegacyKey;
    deviceKey: LegacyKey;
    padd: LegacyKey;
    service: LegacyKey;
    reader: LegacyKey;
    gleanWriter: LegacyKey;
    gleanReader: LegacyKey;
    gleanUnscoped: LegacyKey;
  };
  oauth: {
    clientRowId: string;
    consentId: string;
    access: { id: string; tokenHash: string };
    refresh: { id: string; familyId: string; tokenHash: string };
  };
  documents: Record<LegacyUploader, string>;
}

const Journal = z.looseObject({ entries: z.array(z.looseObject({ tag: z.string() })) });

/** The scratch database's name: the test database's own, so parallel lanes with their own DATABASE_URL_TEST never share it. */
export function scratchDatabaseName({ url, suffix }: { url: string; suffix: string }): string {
  return `${new URL(url).pathname.slice(1)}_${suffix}`;
}

export async function dropScratchDatabase({ admin, name }: { admin: postgres.Sql; name: string }): Promise<void> {
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
}

/**
 * Creates the scratch database `name` beside the one `url` names, migrates it
 * to master's last migration through a copy of the migrations folder, writes
 * the credentials as master's binary leaves them, then applies every later
 * migration. `onCut` receives the journal index the copy stops at. Returns an
 * open client on the scratch database; the caller ends it and drops the
 * database.
 */
export async function upgradeLegacyDatabase({
  admin,
  url,
  name,
  credentials,
  onCut,
}: {
  admin: postgres.Sql;
  url: string;
  name: string;
  credentials: LegacyCredentials;
  onCut: (stop: number) => void;
}): Promise<postgres.Sql> {
  await dropScratchDatabase({ admin, name });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const scratchUrl = new URL(url);
  scratchUrl.pathname = `/${name}`;
  const scratch = postgres(scratchUrl.toString(), { max: 1, onnotice: () => undefined });
  const tmp = mkdtempSync(join(tmpdir(), 'primer-upgrade-'));
  try {
    // A copy of the migrations folder that stops at master's last migration.
    const oldFolder = join(tmp, 'drizzle-0015');
    cpSync(drizzleDir, oldFolder, { recursive: true });
    const journalPath = join(oldFolder, 'meta/_journal.json');
    const journal = Journal.parse(JSON.parse(readFileSync(journalPath, 'utf8')));
    const stop = journal.entries.findIndex((e) => e.tag === MASTER_LAST_MIGRATION);
    onCut(stop);
    journal.entries = journal.entries.slice(0, stop + 1);
    writeFileSync(journalPath, JSON.stringify(journal));
    await migrate(drizzle(scratch), { migrationsFolder: oldFolder });

    await seedLegacyCredentials({ scratch, credentials });

    await migrate(drizzle(scratch), { migrationsFolder: drizzleDir }); // the upgrade under test
    return scratch;
  } catch (err) {
    await scratch.end({ timeout: 5 });
    throw err;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Credentials as master's binary leaves them. */
async function seedLegacyCredentials({
  scratch,
  credentials: { keys, oauth, documents },
}: {
  scratch: postgres.Sql;
  credentials: LegacyCredentials;
}): Promise<void> {
  const { padd, service, reader, gleanWriter } = LEGACY_SCOPES;
  await scratch`INSERT INTO users (id, email, display_name) VALUES
                ('service-claude', 'svc@example.com', 'Claude'),
                ('padd-user', 'padd@example.com', 'Padd'),
                ('oauth-user', 'oauth@example.com', 'OAuth')
                ON CONFLICT (id) DO NOTHING`;
  // As POST /api/service-accounts inserts one (routes/serviceAccounts.ts).
  await scratch`INSERT INTO users (id, email, display_name, is_service_account) VALUES
                ('service-glean', 'service-glean@service-accounts.invalid', 'Glean', true)`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix) VALUES
                (${keys.pat.id}, 'mock-user-1', 'laptop script', ${keys.pat.tokenHash}, ${keys.pat.tokenPrefix})`;
  // master's /api/device gave its keys a 90-day expiry; keys people created had none.
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, expires_at) VALUES
                (${keys.deviceKey.id}, 'mock-user-1', 'device login', ${keys.deviceKey.tokenHash}, ${keys.deviceKey.tokenPrefix},
                 now() + interval '60 days')`;
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes) VALUES
                (${keys.padd.id}, 'padd-user', 'padd', ${keys.padd.tokenHash}, ${keys.padd.tokenPrefix}, ${padd}),
                (${keys.service.id}, 'service-claude', 'claude tag', ${keys.service.tokenHash}, ${keys.service.tokenPrefix},
                 ${service}),
                (${keys.reader.id}, 'padd-user', 'reader', ${keys.reader.tokenHash}, ${keys.reader.tokenPrefix}, ${reader}),
                (${keys.gleanWriter.id}, 'service-glean', 'glean writer', ${keys.gleanWriter.tokenHash}, ${keys.gleanWriter.tokenPrefix},
                 ${gleanWriter}),
                (${keys.gleanReader.id}, 'service-glean', 'glean reader', ${keys.gleanReader.tokenHash}, ${keys.gleanReader.tokenPrefix},
                 ${reader})`;
  // An admin-minted token from before scopes were required: no scopes, no expiry.
  await scratch`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix) VALUES
                (${keys.gleanUnscoped.id}, 'service-glean', 'glean legacy', ${keys.gleanUnscoped.tokenHash}, ${keys.gleanUnscoped.tokenPrefix})`;
  await scratch`INSERT INTO oauth_clients (id, client_id, client_name, redirect_uris, grant_types) VALUES
                (${oauth.clientRowId}, ${CLIENT_ID}, 'Claude', '["https://claude.ai/api/mcp/auth_callback"]'::jsonb,
                 '["authorization_code","refresh_token"]'::jsonb)`;
  await scratch`INSERT INTO oauth_consents (id, user_id, client_id, scopes) VALUES
                (${oauth.consentId}, 'oauth-user', ${CLIENT_ID}, '["primer"]'::jsonb)`;
  await scratch`INSERT INTO oauth_access_tokens (id, token_hash, user_id, client_id, scopes, expires_at) VALUES
                (${oauth.access.id}, ${oauth.access.tokenHash}, 'oauth-user', ${CLIENT_ID}, '["primer"]'::jsonb, now() + interval '1 hour')`;
  await scratch`INSERT INTO oauth_refresh_tokens (id, family_id, token_hash, user_id, client_id, scopes, expires_at) VALUES
                (${oauth.refresh.id}, ${oauth.refresh.familyId}, ${oauth.refresh.tokenHash}, 'oauth-user', ${CLIENT_ID}, '["primer"]'::jsonb,
                 now() + interval '30 days')`;
  for (const [uploader, docId] of Object.entries(documents)) {
    await scratch`INSERT INTO documents (id, title, uploader_id) VALUES (${docId}, 'Plan', ${uploader})`;
    await scratch`INSERT INTO versions (id, document_id, version_number, storage_key, size_bytes)
                  VALUES (${randomUUID()}, ${docId}, 1, 'v1/a.html', 5)`;
  }
}

const COPIED = ['users', 'oauth_clients', 'oauth_consents', 'oauth_access_tokens', 'oauth_refresh_tokens', 'api_tokens', 'documents', 'versions'];
const AggregatedRows = z.array(z.object({ rows: z.string() }));

/** Copies the migrated rows into the database `into` connects to, keeping any row it already has. */
async function copyMigratedRows({ from, into }: { from: postgres.Sql; into: postgres.Sql }): Promise<void> {
  for (const table of COPIED) {
    const [{ rows }] = AggregatedRows.parse(await from`SELECT coalesce(json_agg(t), '[]')::text AS rows FROM ${from(table)} t`);
    await into`INSERT INTO ${into(table)} SELECT * FROM json_populate_recordset(null::${into(table)}, ${rows}::text::json) ON CONFLICT DO NOTHING`;
  }
}

export interface UpgradedCredentials {
  /** The OAuth client the legacy grant and tokens belong to. */
  clientId: string;
  /** The scopes the legacy scoped keys were minted with. */
  legacyScopes: typeof LEGACY_SCOPES;
}

/** An upgraded scratch database, kept open so each test can copy its rows. */
export interface UpgradedDatabase extends UpgradedCredentials {
  /** Copies the upgraded rows into the test database, keeping any row it already has. */
  seed(): Promise<void>;
  /** Ends both connections and drops the scratch database. */
  drop(): Promise<void>;
}

/**
 * Runs, once, the upgrade of a database holding `credentials` from master's
 * last migration to this branch's, on a scratch database beside the one `url`
 * names (the test database). The upgrade is the slow part; the test setup
 * empties the test database before every test, so each test calls `seed` to
 * copy the upgraded rows across. The caller calls `drop` when done.
 */
export async function upgradeCredentials({
  url,
  credentials,
}: {
  url: string;
  credentials: LegacyCredentials;
}): Promise<UpgradedDatabase> {
  const admin = postgres(url, { max: 1, onnotice: () => undefined });
  const name = scratchDatabaseName({ url, suffix: 'upgrade_scratch' });
  const scratch = await upgradeLegacyDatabase({
    admin,
    url,
    name,
    credentials,
    onCut: (stop) => {
      if (stop <= 0) throw new Error(`${MASTER_LAST_MIGRATION} is not in the migration journal`);
    },
  }).catch(async (err: unknown) => {
    try {
      await dropScratchDatabase({ admin, name });
    } finally {
      await admin.end({ timeout: 5 });
    }
    throw err;
  });
  return {
    clientId: CLIENT_ID,
    legacyScopes: LEGACY_SCOPES,
    seed: () => copyMigratedRows({ from: scratch, into: admin }),
    drop: async () => {
      try {
        await scratch.end({ timeout: 5 });
      } finally {
        try {
          await dropScratchDatabase({ admin, name });
        } finally {
          await admin.end({ timeout: 5 });
        }
      }
    },
  };
}
