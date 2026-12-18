import type { ExpectedRow } from '../compare.ts';

/**
 * What the upgrade from @primer/api 0.5.0 is meant to change in the seeded
 * data, as the reads show it. Written from the documents cited on each row,
 * never from a run's output. A row's source is the design specification, a
 * changeset, a migration's own text, or the published types in
 * packages/api-types/src; nothing else.
 *
 * Keys with no row keep exactly what they had: "reader" and "reviewer reader"
 * are scoped keys that could not create documents
 * (docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:310),
 * and so is the service token "bot reader" (same spec, line 312).
 */

const SPEC = 'identity-authorizations-design.md';
const CHANGESET = '.changeset/identity-authorizations.md';

// The five scope bundles as eleven fine scopes (same spec, D2, lines 55-66;
// packages/api-types/src/scopes.ts:52-58).
const ALL_ELEVEN = [
  'documents:read',
  'users:read',
  'documents:write',
  'comments:write',
  'events:write',
  'folders:write',
  'collaborators:manage',
  'documents:publish',
  'documents:create_org',
  'documents:share_external',
  'documents:delete',
];

// The default bundle (`read`, `write`, `share`) as fine scopes: same spec, D2, lines 55-66, and
// SCOPE_BUNDLES in packages/api-types/src/scopes.ts. It leaves out `delete` and
// `share_external` (same spec, declared difference 4, line 329).
const DEFAULT_BUNDLE = [
  'documents:read',
  'users:read',
  'documents:write',
  'comments:write',
  'events:write',
  'folders:write',
  'collaborators:manage',
  'documents:publish',
  'documents:create_org',
];

/**
 * Rows for answers that gain a record of how a change was made (spec D7, line
 * 124: "Comments and threads also return via"; "The events API returns via").
 * A row written before the upgrade has no record: the migration adds each
 * column with no value (apps/api/drizzle/0016_identity_authorizations.sql:42,
 * :44 and :64), and the published types allow null
 * (packages/api-types/src/index.ts:187, :202 and :678).
 */
function noRecord(read: string, places: readonly string[], source: string): ExpectedRow[] {
  return places.map((place) => ({ read, place, after: null, source }));
}

const THREAD_SOURCE = `${SPEC}:124, 0016_identity_authorizations.sql:42 and :64, packages/api-types/src/index.ts:187 and :202`;
const EVENT_SOURCE = `${SPEC}:124, 0016_identity_authorizations.sql:44, packages/api-types/src/index.ts:678`;

/** Two threads of two comments each, and one thread of two comments. */
const TWO_THREADS = [
  'threads[0].resolvedVia',
  'threads[0].comments[0].via',
  'threads[0].comments[1].via',
  'threads[1].resolvedVia',
  'threads[1].comments[0].via',
  'threads[1].comments[1].via',
];
const ONE_THREAD = ['threads[0].resolvedVia', 'threads[0].comments[0].via', 'threads[0].comments[1].via'];

export const expected: readonly ExpectedRow[] = [
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:308
  // "Unscoped API key a person created | everything the principal can do | all five scopes".
  {
    read: 'GET /api/tokens as seed-owner',
    place: 'tokens[name="laptop script"].scopes',
    after: ALL_ELEVEN,
    source: `${SPEC}:308`,
  },
  {
    read: 'GET /api/tokens as seed-reviewer',
    place: 'tokens[name="reviewer script"].scopes',
    after: ALL_ELEVEN,
    source: `${SPEC}:308`,
  },
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:310
  // "Scoped API key | ... | exactly its scopes, plus documents:create_org if it could create documents"
  // (documents:write is the scope that creates documents; same spec, lines 318-321).
  {
    read: 'GET /api/tokens as seed-owner',
    place: 'tokens[name="writer"].scopes',
    after: ['documents:read', 'documents:write', 'documents:create_org'],
    source: `${SPEC}:310`,
  },
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:309
  // "Key from the old device login (`/api/device`) | everything the principal can do | the default bundle:
  // `read`, `write`, `share`". It was issued by the old device login, so it carries a name given by the
  // client label and no scopes before the upgrade.
  {
    read: 'GET /api/tokens as seed-owner',
    place: 'tokens[name="device login"].scopes',
    after: DEFAULT_BUNDLE,
    source: `${SPEC}:309`,
  },
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:329
  // "4. Connectors and old device-login keys lose `delete` and `share_external`." A route that needs
  // `share_external` answers a device-login key 403 after the upgrade; an unscoped key people created
  // keeps all five scopes and is not refused (line 308).
  {
    read: 'GET /api/documents/:document/external-share as key "device login"',
    place: '(status)',
    after: 403,
    source: `${SPEC}:329 and :309`,
  },
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:324
  // "1. Managing keys and grants becomes session-only (D2)." Listing keys was open to an unscoped key
  // (and so to a device-login key); after the upgrade every key is refused.
  {
    read: 'GET /api/tokens as key "laptop script"',
    place: '(status)',
    after: 403,
    source: `${SPEC}:324`,
  },
  {
    read: 'GET /api/tokens as key "device login"',
    place: '(status)',
    after: 403,
    source: `${SPEC}:324`,
  },
  // The old device login routes are gone: ".changeset/identity-authorizations.md": "the old `/api/device`
  // login and its `/device` page are removed (keys it issued keep working)"; spec lines 22 and 274. Of its
  // routes only this one is a GET; the others (POST) are not read.
  {
    read: 'GET /api/device/pending?userCode=:usercode as seed-owner',
    place: '(status)',
    after: 404,
    source: `${CHANGESET}; ${SPEC}:274`,
  },

  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:311
  // "OAuth grant (MCP connectors) | everything the principal can do | the default bundle: `read`, `write`, `share`".
  // GET /api/authorizations is new (the last release answers it 404), so these rows are literals the
  // answer after the upgrade must hold, not changes from an old answer. The grant is the one the seed
  // made, the only grant this person has; an entry with kind "oauth_grant" is a grant and its
  // clientName is the name its client registered with (packages/api-types/src/index.ts:365-386).
  {
    read: 'GET /api/authorizations as seed-owner',
    place: 'authorizations[kind="oauth_grant"].scopes',
    after: DEFAULT_BUNDLE,
    source: `${SPEC}:311`,
  },
  {
    read: 'GET /api/authorizations as seed-owner',
    place: 'authorizations[kind="oauth_grant"].clientName',
    after: 'Upgrade check connector',
    source: 'packages/api-types/src/index.ts:375-377',
  },

  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:312
  // "Admin service token | its scopes | exactly its scopes (plus documents:create_org as above)".
  {
    read: 'GET /api/service-accounts as seed-owner',
    place: 'serviceAccounts[name="Upgrade check bot"].tokens[name="bot writer"].scopes',
    after: ['documents:read', 'documents:write', 'documents:create_org'],
    source: `${SPEC}:312`,
  },

  // Who a person is: a person is not a service account (the published type
  // MeResponse; spec D11).
  {
    read: 'GET /api/me as seed-owner',
    place: 'isServiceAccount',
    after: false,
    source: 'packages/api-types/src/index.ts:142, identity-authorizations-design.md D11',
  },
  {
    read: 'GET /api/me as seed-reviewer',
    place: 'isServiceAccount',
    after: false,
    source: 'packages/api-types/src/index.ts:142, identity-authorizations-design.md D11',
  },

  // Whether an admin may mint a key for an account: true for an account that
  // cannot sign in through the identity provider, which both of these are
  // (packages/api-types/src/index.ts:415-422; the seeded Claude account says so
  // in apps/api/drizzle/0011_seed_service_user.sql, "cannot log in interactively").
  {
    read: 'GET /api/service-accounts as seed-owner',
    place: 'serviceAccounts[name="Upgrade check bot"].canMintKeys',
    after: true,
    source: 'packages/api-types/src/index.ts:415-422',
  },
  {
    read: 'GET /api/service-accounts as seed-owner',
    place: 'serviceAccounts[name="Claude"].canMintKeys',
    after: true,
    source: 'packages/api-types/src/index.ts:415-422, 0011_seed_service_user.sql',
  },

  ...noRecord('GET /api/versions/:version/threads as seed-owner', TWO_THREADS, THREAD_SOURCE),
  ...noRecord('GET /api/versions/:revision/threads as seed-owner', ONE_THREAD, THREAD_SOURCE),

  ...noRecord('GET /api/documents/:document/events as seed-owner', ['events[0].via', 'events[1].via'], EVENT_SOURCE),
  ...noRecord('GET /api/documents/:document/events as seed-reviewer', ['events[0].via', 'events[1].via'], EVENT_SOURCE),
  ...noRecord('GET /api/documents/:reviewed/events as seed-owner', ['events[0].via'], EVENT_SOURCE),
];
