import type { Person } from './client.ts';
import type { EmptyByDesign, Volatile } from './compare.ts';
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
  { path: '/api/me', as: 'seed-owner' },
  { path: '/api/me', as: 'seed-reviewer' },
  { path: '/api/tokens', as: 'seed-owner' },
  { path: '/api/tokens', as: 'seed-reviewer' },
  { path: '/api/service-accounts', as: 'seed-owner' },
  { path: '/api/admin/stats', as: 'seed-owner' },

  { path: '/api/documents/:document', as: 'seed-owner' },
  { path: '/api/documents/:document', as: 'seed-reviewer' },
  { path: '/api/documents/:private', as: 'seed-owner' },
  { path: '/api/documents/:private', as: 'seed-reviewer' },
  { path: '/api/documents/:reviewed', as: 'seed-owner' },
  { path: '/api/documents/:reviewed', as: 'seed-reviewer' },
  { path: '/api/documents/:document/versions', as: 'seed-owner' },
  { path: '/api/versions/:version/content', as: 'seed-owner' },
  { path: '/api/versions/:revision/content', as: 'seed-owner' },
  { path: '/api/versions/:version/threads', as: 'seed-owner' },
  { path: '/api/versions/:revision/threads', as: 'seed-owner' },
  { path: '/api/documents/:document/collaborators', as: 'seed-owner' },
  { path: '/api/documents/:private/collaborators', as: 'seed-owner' },
  { path: '/api/documents/:reviewed/collaborators', as: 'seed-owner' },
  { path: '/api/documents/:document/events', as: 'seed-owner' },
  { path: '/api/documents/:document/events', as: 'seed-reviewer' },
  { path: '/api/documents/:reviewed/events', as: 'seed-owner' },
  { path: '/api/documents/:document/external-share', as: 'seed-owner' },
  { path: '/api/documents/:document/external-share/views', as: 'seed-owner' },

  { path: '/api/library', as: 'seed-owner' },
  { path: '/api/library', as: 'seed-reviewer' },
  { path: '/api/library', as: { key: 'laptop script' } },
  { path: '/api/library', as: { key: 'reader' } },
  { path: '/api/library', as: { key: 'writer' } },
  { path: '/api/library', as: { key: 'reviewer script' } },
  { path: '/api/library', as: { key: 'reviewer reader' } },

  { path: '/api/users?q=Blake', as: 'seed-owner' },
  { path: '/api/users/lookup?email=blake.seed@example.com', as: 'seed-owner' },
  { path: '/api/users/mentionable', as: 'seed-owner' },

  // What each old key may still do. A key either keeps answering 200 or changes
  // status as the table says; a key that is refused both before and after is not
  // read, because the refusal's wording is not something the table describes.
  { path: '/api/users?q=Blake', as: { key: 'laptop script' } },
  { path: '/api/documents/:document/collaborators', as: { key: 'laptop script' } },
  { path: '/api/documents/:document/external-share', as: { key: 'laptop script' } },
  { path: '/api/tokens', as: { key: 'laptop script' } },
  { path: '/api/documents/:document/versions', as: { key: 'reader' } },
  { path: '/api/documents/:document/versions', as: { key: 'writer' } },
  { path: '/api/library', as: { key: 'device login' } },
  { path: '/api/users?q=Blake', as: { key: 'device login' } },
  { path: '/api/documents/:document/collaborators', as: { key: 'device login' } },
  { path: '/api/documents/:document/external-share', as: { key: 'device login' } },
  { path: '/api/tokens', as: { key: 'device login' } },
];

/**
 * Routes the last release does not have, read after the upgrade only. With no
 * old answer to compare with, what each must answer is written in the table as
 * literals (rows with this read), and the run checks each row against the
 * answer. On the last release each must answer 404: when it does not, the route
 * has been released, and the read belongs in READS.
 */
export const NEW_ROUTE_READS: readonly Read[] = [{ path: '/api/authorizations', as: 'seed-owner' }];

/**
 * Routes the upgrade removes. They are not in scopes.ts any more, so they are
 * kept out of READS (coverage.spec.ts compares READS with the routes that
 * exist); the run reads them the same way, before and after.
 */
export const REMOVED_ROUTE_READS: readonly Read[] = [{ path: '/api/device/pending?userCode=:usercode', as: 'seed-owner' }];

/**
 * Reads that answer an empty list on both versions, each with the reason. Such
 * a read compares nothing (compare.ts, findEmptyReads), so it has to be here to
 * pass; an entry for a read that is not empty on both versions fails the run.
 */
export const EMPTY_BY_DESIGN: readonly EmptyByDesign[] = [
  {
    read: 'GET /api/documents/:document/external-share/views as seed-owner',
    reason: 'no outside person views the share in the seed',
  },
];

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
