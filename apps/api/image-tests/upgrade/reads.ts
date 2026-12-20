import type { Person } from './client.ts';
import type { EmptyByDesign, Volatile } from './compare.ts';
import type { KeyName, PersonOrState } from './seed.ts';

/**
 * The fixed list of GET requests answered before and after the upgrade, in
 * the order they run. Paths name seed steps where an id goes. A read as a key
 * also proves the key still works, with its scopes, on both versions.
 *
 * Every GET route that scopes.ts lists is either here or in NOT_READ
 * (coverage.spec.ts fails otherwise), so a new route has to be decided.
 *
 * A few entries are writes (`method`). They are probes that a credential is refused, aimed at an id
 * that does not exist, so that nothing can change if one is ever let through.
 */

/** An id no document, version, thread or comment has. A write aimed at it changes nothing. */
export const NO_SUCH_ID = '7b1f4c2e-9d3a-4e58-a6c1-2f0d8e5b9a47';

export interface Read {
  /** GET unless said. A write is only ever a statusOnly probe of a refusal. */
  method?: 'POST' | 'DELETE';
  path: string;
  as: Person | { key: KeyName };
  /** The person or state this probe shows refused (coverage.spec.ts: each has at least one). */
  covers?: PersonOrState;
  /**
   * Compare the status only. For a probe that is refused on the last release: what it must show is that
   * it is still refused, and the refusal's wording is not described by anything the table may cite, so
   * it is not compared. A refusal that turns into an answer is a difference with no row, and fails.
   * The run checks that every such probe is in fact refused on the last release.
   */
  statusOnly?: true;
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

  // A document one person was added to and removed from, one who stayed, and one that was trashed.
  { path: '/api/documents/:removed', as: 'seed-reviewer' },
  { path: '/api/documents/:removed/collaborators', as: 'seed-owner' },

  // What each old key may still do. A key either keeps answering 200 or changes
  // status as the table says. What a key is refused both before and after is read
  // for its status only, further down.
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

  // What a key of the service account may still do.
  { path: '/api/documents/:document/versions', as: { key: 'service token' } },

  // A person with no role: what an organisation-visible document shows them, and what it does not.
  { path: '/api/documents/:document', as: 'seed-stranger' },
  { path: '/api/library', as: 'seed-stranger' },

  // Refused on the last release, and so read for their status only (see Read.statusOnly). A refusal that
  // turns into an answer is a credential that gained access, or a person who did. Every credential the
  // seed holds has at least one (coverage.spec.ts).
  //
  // A key or grant with no scopes, which the last release read as unrestricted, and the connector's
  // access token, are still refused a route only a browser session may use.
  { path: '/api/admin/stats', as: { key: 'laptop script' }, statusOnly: true },
  { path: '/api/admin/stats', as: { key: 'reviewer script' }, statusOnly: true },
  { path: '/api/admin/stats', as: { key: 'device login' }, statusOnly: true },
  { path: '/api/admin/stats', as: { key: 'connector token' }, statusOnly: true },
  // A scoped key, or a token of the service account, is refused what its scopes do not cover.
  { path: '/api/users?q=Blake', as: { key: 'reader' }, statusOnly: true },
  { path: '/api/users?q=Blake', as: { key: 'writer' }, statusOnly: true },
  { path: '/api/users?q=Blake', as: { key: 'reviewer reader' }, statusOnly: true },
  { path: '/api/users?q=Blake', as: { key: 'service token' }, statusOnly: true },
  { path: '/api/documents/:document/external-share', as: { key: 'reader' }, statusOnly: true },
  // A key its owner revoked.
  { path: '/api/me', as: { key: 'revoked key' }, statusOnly: true },
  // A person who holds no role on a private document: the document, its content, who else is on it, its
  // comments and its events. One who was removed from it. The trashed document.
  { path: '/api/documents/:private', as: 'seed-stranger', statusOnly: true, covers: 'stranger' },
  { path: '/api/versions/:privateversion/content', as: 'seed-stranger', statusOnly: true, covers: 'stranger' },
  { path: '/api/documents/:private/collaborators', as: 'seed-stranger', statusOnly: true, covers: 'stranger' },
  { path: '/api/versions/:privateversion/threads', as: 'seed-stranger', statusOnly: true, covers: 'stranger' },
  { path: '/api/documents/:private/events', as: 'seed-stranger', statusOnly: true, covers: 'stranger' },
  { path: '/api/documents/:removed', as: 'seed-stranger', statusOnly: true, covers: 'removed collaborator' },
  { path: '/api/versions/:removedversion/content', as: 'seed-stranger', statusOnly: true, covers: 'removed collaborator' },
  { path: '/api/documents/:trashed', as: 'seed-owner', statusOnly: true, covers: 'trashed document' },

  // Writes a scoped credential is refused on the last release: the scope each needs is not one it holds
  // (a read-only key may not delete; a key with documents:write has no comments:write; a read-only key
  // has no events:write). The scope check runs before any handler, and a key skips the CSRF check, so a
  // refusal is a 403 and a credential that gained the scope is answered 404, as the id does not exist.
  { method: 'DELETE', path: `/api/documents/${NO_SUCH_ID}`, as: { key: 'reader' }, statusOnly: true },
  { method: 'POST', path: `/api/threads/${NO_SUCH_ID}/resolve`, as: { key: 'writer' }, statusOnly: true },
  { method: 'DELETE', path: `/api/comments/${NO_SUCH_ID}`, as: { key: 'reviewer reader' }, statusOnly: true },
  { method: 'POST', path: `/api/documents/${NO_SUCH_ID}/events`, as: { key: 'service token' }, statusOnly: true },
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
  return `${read.method ?? 'GET'} ${read.path} as ${who}`;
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
    read: 'GET /api/service-accounts',
    place: 'serviceAccounts[*].tokens[*].lastUsedAt',
    reason:
      'set when the token is used, at most once a minute (auth/bearer.ts); the reads use the kept token, so whether it moves between two reads depends on how much time passed',
  },
  {
    read: 'GET /api/tokens',
    place: 'tokens[*].lastUsedAt',
    reason:
      'set when the key is used, at most once a minute (auth/bearer.ts); the reads use every key, so whether it moves between two reads depends on how much time passed',
  },
];
