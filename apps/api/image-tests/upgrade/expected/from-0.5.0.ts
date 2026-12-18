import type { ExpectedRow } from '../compare.ts';

/**
 * What the upgrade from @primer/api 0.5.0 is meant to change in the seeded
 * data, as the reads show it. Written from the documents cited on each row,
 * never from a run's output. The key "reader" has no row: a scoped key that
 * could not create documents keeps exactly its scopes
 * (docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:310).
 */
export const expected: readonly ExpectedRow[] = [
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:308
  // "Unscoped API key a person created | everything the principal can do | all five scopes".
  // The five scopes are bundles of these eleven fine scopes (same spec, D2, lines 55-66;
  // packages/api-types/src/scopes.ts:52-58).
  {
    read: 'GET /api/tokens as mock-user-1',
    place: 'tokens[name="laptop script"].scopes',
    after: [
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
    ],
    source: 'identity-authorizations-design.md:308',
  },
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:310
  // "Scoped API key | ... | exactly its scopes, plus documents:create_org if it could create documents"
  // (documents:write is the scope that creates documents; same spec, lines 318-321).
  {
    read: 'GET /api/tokens as mock-user-1',
    place: 'tokens[name="writer"].scopes',
    after: ['documents:read', 'documents:write', 'documents:create_org'],
    source: 'identity-authorizations-design.md:310',
  },
  // docs/superpowers/specs/2026-12-09-identity-authorizations-design.md:124
  // "Comments and threads also return via (author, resolver)". A row written before
  // the upgrade has no record: the migration adds the columns with no value
  // (apps/api/drizzle/0016_identity_authorizations.sql:42 and :64).
  {
    read: 'GET /api/versions/:version/threads as mock-user-1',
    place: 'threads[0].resolvedVia',
    after: null,
    source: 'identity-authorizations-design.md:124, 0016_identity_authorizations.sql:64',
  },
  {
    read: 'GET /api/versions/:version/threads as mock-user-1',
    place: 'threads[0].comments[0].via',
    after: null,
    source: 'identity-authorizations-design.md:124, 0016_identity_authorizations.sql:42',
  },
  {
    read: 'GET /api/versions/:version/threads as mock-user-1',
    place: 'threads[0].comments[1].via',
    after: null,
    source: 'identity-authorizations-design.md:124, 0016_identity_authorizations.sql:42',
  },
];
