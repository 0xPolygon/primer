import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';
// The upgrade of a database that already holds credentials, from master's last
// migration to this branch's, asserted on the scratch database's rows. The
// app's checks on the same upgrade (the credentials still authenticate and
// act with their cutover scopes) are in apps/api, through seedUpgradedCredentials.
import { afterAll, beforeAll, describe, it, expect } from 'vitest';

import { FULL_ACCESS } from '@polygonlabs/primer-api-types';

import type { LegacyCredentials, LegacyKey } from '../src/testing/upgrade.ts';

import {
  LEGACY_SCOPES,
  drizzleDir,
  dropScratchDatabase,
  scratchDatabaseName,
  upgradeLegacyDatabase,
} from '../src/testing/upgrade.ts';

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
const { padd: PADD, service: SERVICE, reader: READER, gleanWriter: GLEAN_WRITER } = LEGACY_SCOPES;
const CREATES_ORG = 'documents:create_org';
const sorted = (xs: readonly string[]) => [...xs].sort();

// The rows only need distinct ids and hashes; nothing here authenticates with them.
const run = randomUUID();
const key = (label: string): LegacyKey => ({
  id: randomUUID(),
  tokenHash: `upgrade-${label}-${run}`,
  tokenPrefix: label.slice(0, 8),
});
const credentials: LegacyCredentials = {
  keys: {
    pat: key('pat'),
    deviceKey: key('device'),
    padd: key('padd'),
    service: key('service'),
    reader: key('reader'),
    gleanWriter: key('glean-writer'),
    gleanReader: key('glean-reader'),
    gleanUnscoped: key('glean-unscoped'),
  },
  oauth: {
    clientRowId: randomUUID(),
    consentId: randomUUID(),
    access: { id: randomUUID(), tokenHash: `upgrade-access-${run}` },
    refresh: { id: randomUUID(), familyId: randomUUID(), tokenHash: `upgrade-refresh-${run}` },
  },
  documents: {
    'mock-user-1': randomUUID(),
    'padd-user': randomUUID(),
    'service-claude': randomUUID(),
    'service-glean': randomUUID(),
    'oauth-user': randomUUID(),
  },
};
const { keys, oauth } = credentials;

function testUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  return url;
}

// Its own scratch database, apart from the one the app's fixture uses.
const SCRATCH_DB = scratchDatabaseName({ url: testUrl(), suffix: 'upgrade_migrations' });
let admin: postgres.Sql;
let scratch: postgres.Sql | undefined;

function scratchDb(): postgres.Sql {
  if (!scratch) throw new Error('the scratch upgrade did not run');
  return scratch;
}

beforeAll(async () => {
  admin = postgres(testUrl(), { max: 1, onnotice: () => undefined });
  scratch = await upgradeLegacyDatabase({
    admin,
    url: testUrl(),
    name: SCRATCH_DB,
    credentials,
    onCut: (stop) => {
      expect(stop).toBeGreaterThan(0);
    },
  });
});

afterAll(async () => {
  await scratch?.end({ timeout: 5 });
  await dropScratchDatabase({ admin, name: SCRATCH_DB });
  await admin.end({ timeout: 5 });
});

describe('upgrading a database that already holds credentials', () => {
  // Defect caught: a change to the cutover backfill in the migrations, or to a
  // migration it depends on, that gives an existing credential other scopes,
  // leaves one unscoped, or drops the grant's label and resource.
  it('writes the cutover table: nothing left unscoped, scoped keys keep their scopes', async () => {
    const db = scratchDb();
    expect(sorted(ALL_FIVE)).toEqual(sorted(FULL_ACCESS));

    const rows = await db`SELECT id, scopes FROM api_tokens`;
    const scopesOf = (id: string) => sorted(rows.find((k) => k.id === id)?.scopes);
    expect(scopesOf(keys.pat.id)).toEqual(sorted(ALL_FIVE));
    expect(scopesOf(keys.deviceKey.id)).toEqual(sorted(DEFAULT_BUNDLE));
    expect(scopesOf(keys.padd.id)).toEqual(sorted([...PADD, CREATES_ORG]));
    expect(scopesOf(keys.service.id)).toEqual(sorted([...SERVICE, CREATES_ORG]));
    expect(scopesOf(keys.reader.id)).toEqual(sorted(READER));
    expect(scopesOf(keys.gleanWriter.id)).toEqual(sorted([...GLEAN_WRITER, CREATES_ORG]));
    expect(scopesOf(keys.gleanReader.id)).toEqual(sorted(READER));
    // The outcome spec D11 states: the backfill gives a service account's unscoped token every scope,
    // and the cutover SQL is frozen; such keys are fixed by hand (re-minted or revoked) after the migration.
    expect(scopesOf(keys.gleanUnscoped.id)).toEqual(sorted(ALL_FIVE));
    const flagged = await db`SELECT id FROM users WHERE is_service_account ORDER BY id`;
    expect(flagged.map((r) => r.id)).toEqual(['service-claude', 'service-glean']);
    const [{ n: unscoped }] = await db`SELECT count(*) AS n FROM api_tokens WHERE scopes IS NULL`;
    expect(Number(unscoped)).toBe(0);
    const [cli] = await db`SELECT redirect_uris FROM oauth_clients WHERE client_id = 'primer-mcp'`;
    expect(cli.redirect_uris).toEqual(['http://127.0.0.1/callback']);

    const [grant] = await db`SELECT scopes, label, resource_path FROM oauth_consents WHERE id = ${oauth.consentId}`;
    expect(sorted(grant.scopes)).toEqual(sorted(DEFAULT_BUNDLE));
    expect(grant).toMatchObject({ label: 'Claude', resource_path: '/mcp' });
    for (const table of ['oauth_refresh_tokens', 'oauth_access_tokens']) {
      const tokens = await db`SELECT grant_id, scopes FROM ${db(table)}`;
      expect(tokens.map((r) => ({ grant: r.grant_id, scopes: sorted(r.scopes) }))).toEqual([
        { grant: oauth.consentId, scopes: sorted(DEFAULT_BUNDLE) },
      ]);
    }
  });

  // Defect caught: a cutover statement that is not idempotent, so a re-run (a
  // retried or re-applied migration) widens a key or grant narrowed after the
  // cutover, or relabels a grant.
  it('re-running 0016_identity_authorizations changes nothing', async () => {
    const db = scratchDb();
    // A key and a grant narrowed after the cutover must stay as they are.
    await db`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, scopes)
             VALUES (${randomUUID()}, 'mock-user-1', 'narrow', ${`upgrade-narrow-${run}`}, 'narrow', ${['documents:write']})`;
    await db`UPDATE oauth_consents SET scopes = '["documents:read","users:read"]'::jsonb, label = 'mine'
             WHERE id = ${oauth.consentId}`;
    const snapshot = async () => ({
      keys: await db`SELECT id, scopes FROM api_tokens ORDER BY id`,
      grants: await db`SELECT id, scopes, label, resource_path FROM oauth_consents ORDER BY id`,
      refresh: await db`SELECT id, grant_id, scopes FROM oauth_refresh_tokens ORDER BY id`,
      access: await db`SELECT id, grant_id, scopes FROM oauth_access_tokens ORDER BY id`,
    });
    const before = await snapshot();
    const file = readFileSync(join(drizzleDir, '0016_identity_authorizations.sql'), 'utf8');
    for (const stmt of file.split('--> statement-breakpoint')) {
      if (stmt.trim()) await db.unsafe(stmt);
    }
    expect(await snapshot()).toEqual(before);
  });
});
