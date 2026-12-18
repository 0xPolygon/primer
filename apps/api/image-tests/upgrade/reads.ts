import type { Person } from './client.ts';
import type { Volatile } from './compare.ts';
import type { KeyName } from './seed.ts';

/**
 * The fixed list of GET requests answered before and after the upgrade, in
 * the order they run. Paths name seed steps where an id goes. A read as a key
 * also proves the key still works, with its scopes, on both versions.
 */

export interface Read {
  path: string;
  as: Person | { key: KeyName };
}

export const READS: readonly Read[] = [
  { path: '/api/tokens', as: 'mock-user-1' },
  { path: '/api/documents/:document', as: 'mock-user-1' },
  { path: '/api/documents/:document', as: 'mock-user-2' },
  { path: '/api/documents/:document/versions', as: 'mock-user-1' },
  { path: '/api/versions/:version/content', as: 'mock-user-1' },
  { path: '/api/versions/:version/threads', as: 'mock-user-1' },
  { path: '/api/documents/:document/collaborators', as: 'mock-user-1' },
  { path: '/api/library', as: 'mock-user-1' },
  { path: '/api/library', as: 'mock-user-2' },
  { path: '/api/library', as: { key: 'laptop script' } },
  { path: '/api/library', as: { key: 'reader' } },
  { path: '/api/library', as: { key: 'writer' } },
];

export function readLabel(read: Read): string {
  const who = typeof read.as === 'string' ? read.as : `key "${read.as.key}"`;
  return `GET ${read.path} as ${who}`;
}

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
    read: 'GET /api/tokens',
    place: 'tokens[*].lastUsedAt',
    reason:
      'set when the key is used, at most once a minute (auth/bearer.ts); the reads use every key, so whether it moves between two reads depends on how much time passed',
  },
];
