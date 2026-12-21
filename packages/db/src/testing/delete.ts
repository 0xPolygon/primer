import { inArray, like, or } from 'drizzle-orm';

import type { Database } from '../create.ts';

import { internalsOf } from '../internal.ts';
import {
  apiTokens,
  comments,
  documentCollaborators,
  documents,
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthClients,
  oauthGrants,
  oauthRefreshTokens,
  sessions,
  threads,
  users,
  versions,
} from '../schema.ts';

// Deletes that a test performs in the middle of a run to create a state, beyond
// what truncateAll clears between tests. Each empties its table (or the named
// users) in one statement.

interface WithDatabase {
  database: Database;
}

export async function deleteOAuthClients({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(oauthClients);
}

export async function deleteOAuthGrants({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(oauthGrants);
}

export async function deleteOAuthAuthorizationCodes({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(oauthAuthorizationCodes);
}

export async function deleteOAuthAccessTokens({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(oauthAccessTokens);
}

export async function deleteOAuthRefreshTokens({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(oauthRefreshTokens);
}

export async function deleteSessions({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(sessions);
}

export async function deleteApiTokens({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(apiTokens);
}

/** Every comment, thread, version, collaborator and document, children first. */
export async function deleteDocumentTree({ database }: WithDatabase): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(comments);
  await db.delete(threads);
  await db.delete(versions);
  await db.delete(documentCollaborators);
  await db.delete(documents);
}

export async function deleteUsers({ database, ids }: WithDatabase & { ids: string[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.delete(users).where(inArray(users.id, ids));
}

/** Deletes every user whose id starts with one of the prefixes. */
export async function deleteUsersByIdPrefix({
  database,
  prefixes,
}: WithDatabase & { prefixes: string[] }): Promise<void> {
  // With no prefix the filter is empty and the delete would remove every user.
  if (prefixes.length === 0) throw new Error('deleteUsersByIdPrefix needs at least one prefix');
  const { db } = internalsOf(database);
  await db.delete(users).where(or(...prefixes.map((prefix) => like(users.id, `${prefix}%`))));
}
