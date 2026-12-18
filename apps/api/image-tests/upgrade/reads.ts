import type { Person } from './client.ts';
import type { Volatile } from './compare.ts';
import type { KeyName } from './seed.ts';

/**
 * The fixed list of GET requests answered before and after the upgrade, in
 * the order they run. Paths name seed steps where an id goes. A read as a key
 * also proves the key still works, with its scopes, on both versions.
 *
 * Every GET route that scopes.ts lists is either here or in NOT_READ
 * (coverage.spec.ts fails otherwise), so a new route has to be decided.
 */

export interface Read {
  path: string;
  as: Person | { key: KeyName };
}

export const READS: readonly Read[] = [
  { path: '/api/me', as: 'mock-user-1' },
  { path: '/api/me', as: 'mock-user-2' },
  { path: '/api/tokens', as: 'mock-user-1' },
  { path: '/api/tokens', as: 'mock-user-2' },
  { path: '/api/service-accounts', as: 'mock-user-1' },
  { path: '/api/admin/stats', as: 'mock-user-1' },

  { path: '/api/documents/:document', as: 'mock-user-1' },
  { path: '/api/documents/:document', as: 'mock-user-2' },
  { path: '/api/documents/:private', as: 'mock-user-1' },
  { path: '/api/documents/:private', as: 'mock-user-2' },
  { path: '/api/documents/:reviewed', as: 'mock-user-1' },
  { path: '/api/documents/:reviewed', as: 'mock-user-2' },
  { path: '/api/documents/:document/versions', as: 'mock-user-1' },
  { path: '/api/versions/:version/content', as: 'mock-user-1' },
  { path: '/api/versions/:revision/content', as: 'mock-user-1' },
  { path: '/api/versions/:version/threads', as: 'mock-user-1' },
  { path: '/api/versions/:revision/threads', as: 'mock-user-1' },
  { path: '/api/documents/:document/collaborators', as: 'mock-user-1' },
  { path: '/api/documents/:private/collaborators', as: 'mock-user-1' },
  { path: '/api/documents/:reviewed/collaborators', as: 'mock-user-1' },
  { path: '/api/documents/:document/events', as: 'mock-user-1' },
  { path: '/api/documents/:document/events', as: 'mock-user-2' },
  { path: '/api/documents/:reviewed/events', as: 'mock-user-1' },
  { path: '/api/documents/:document/external-share', as: 'mock-user-1' },
  { path: '/api/documents/:document/external-share/views', as: 'mock-user-1' },

  { path: '/api/library', as: 'mock-user-1' },
  { path: '/api/library', as: 'mock-user-2' },
  { path: '/api/library', as: { key: 'laptop script' } },
  { path: '/api/library', as: { key: 'reader' } },
  { path: '/api/library', as: { key: 'writer' } },
  { path: '/api/library', as: { key: 'reviewer script' } },
  { path: '/api/library', as: { key: 'reviewer reader' } },

  { path: '/api/users?q=Mock', as: 'mock-user-1' },
  { path: '/api/users/lookup?email=mock-reviewer@polygon.technology', as: 'mock-user-1' },
  { path: '/api/users/mentionable', as: 'mock-user-1' },

  // What each old key may still do. A key either keeps answering 200 or changes
  // status as the table says; a key that is refused both before and after is not
  // read, because the refusal's wording is not something the table describes.
  { path: '/api/users?q=Mock', as: { key: 'laptop script' } },
  { path: '/api/documents/:document/collaborators', as: { key: 'laptop script' } },
  { path: '/api/documents/:document/external-share', as: { key: 'laptop script' } },
  { path: '/api/tokens', as: { key: 'laptop script' } },
  { path: '/api/documents/:document/versions', as: { key: 'reader' } },
  { path: '/api/documents/:document/versions', as: { key: 'writer' } },
  { path: '/api/library', as: { key: 'device login' } },
  { path: '/api/users?q=Mock', as: { key: 'device login' } },
  { path: '/api/documents/:document/collaborators', as: { key: 'device login' } },
  { path: '/api/documents/:document/external-share', as: { key: 'device login' } },
  { path: '/api/tokens', as: { key: 'device login' } },
];

/**
 * Routes the upgrade removes. They are not in scopes.ts any more, so they are
 * kept out of READS (coverage.spec.ts compares READS with the routes that
 * exist); the run reads them the same way, before and after.
 */
export const REMOVED_ROUTE_READS: readonly Read[] = [{ path: '/api/device/pending?userCode=:usercode', as: 'mock-user-1' }];

export function readLabel(read: Read): string {
  const who = typeof read.as === 'string' ? read.as : `key "${read.as.key}"`;
  return `GET ${read.path} as ${who}`;
}

/**
 * GET routes (the ones scopes.ts lists) that are not read back, each with the
 * reason. A route that is not read cannot show what a migration did to its
 * rows, so a reason has to say why that is acceptable.
 *
 * Columns that no GET route returns at all are invisible to every read, and
 * so to this test: users.provisioned_as and oauth_access_tokens.family_id
 * (both added by migration 0017).
 */
export const NOT_READ: readonly { route: string; reason: string }[] = [
  {
    route: 'GET /api/documents/:documentId/events/stream',
    reason: 'a stream that does not end; the same rows are read from the events list',
  },
  {
    route: 'GET /api/authorizations',
    reason:
      'needs a stored session, which the test sign-in cannot make. It does not exist on the last release (it answers 404 there), and the ' +
      'only grant it would list is an OAuth grant, which mock sign-in cannot create; ' +
      'oauth_access_tokens.family_id, which no route returns, is not read back either',
  },
];

/**
 * Fields that change because time passes or a key was used, not because of a
 * migration. Each is left out of every comparison, so each needs its reason;
 * the run checks the list is enough by reading twice before the upgrade.
 */
export const VOLATILE: readonly Volatile[] = [
  {
    read: 'GET /api/versions/:version/threads',
    place: 'asOf',
    reason: 'the server clock at the moment of the read (routes/threads.ts)',
  },
  {
    read: 'GET /api/versions/:revision/threads',
    place: 'asOf',
    reason: 'the server clock at the moment of the read (routes/threads.ts)',
  },
  {
    read: 'GET /api/tokens',
    place: 'tokens[*].lastUsedAt',
    reason:
      'set when the key is used, at most once a minute (auth/bearer.ts); the reads use every key, so whether it moves between two reads depends on how much time passed',
  },
];
