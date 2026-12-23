import { and, eq, inArray, isNull } from 'drizzle-orm';

import type { Database } from '../create.ts';

import { internalsOf } from '../internal.ts';
import {
  users,
  sessions,
  apiTokens,
  documents,
  versions,
  threads,
  comments,
  events,
  documentViews,
  documentFolders,
  documentCollaborators,
  externalViews,
  oauthGrants,
  oauthAuthorizationCodes,
  oauthAccessTokens,
  oauthRefreshTokens,
  oauthConsentRequests,
  externalOtps,
} from '../schema.ts';

// Each read returns the table's rows in the table's own types, filtered by the
// fields given (none given: every row), in no particular order.

interface WithDatabase {
  database: Database;
}

// A filter given as undefined would silently read every row, so a test whose id
// was never set could pass against the whole table. Refuse it.
function refuseUndefinedFilters(filters: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(filters)) {
    if (value === undefined) throw new Error(`read fixture filter "${name}" is undefined`);
  }
}

export async function readUsers({ database, ...filters }: WithDatabase & { id?: (typeof users.$inferSelect)['id']; isServiceAccount?: (typeof users.$inferSelect)['isServiceAccount']; ids?: (typeof users.$inferSelect)['id'][] }): Promise<(typeof users.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(users).where(and(
    filters.id === undefined ? undefined : eq(users.id, filters.id),
    filters.isServiceAccount === undefined ? undefined : eq(users.isServiceAccount, filters.isServiceAccount),
    filters.ids === undefined ? undefined : inArray(users.id, filters.ids),
  ));
}

export async function readSessions({ database, ...filters }: WithDatabase & { id?: (typeof sessions.$inferSelect)['id']; userId?: (typeof sessions.$inferSelect)['userId'] }): Promise<(typeof sessions.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(sessions).where(and(
    filters.id === undefined ? undefined : eq(sessions.id, filters.id),
    filters.userId === undefined ? undefined : eq(sessions.userId, filters.userId),
  ));
}

export async function readApiTokens({ database, ...filters }: WithDatabase & { id?: (typeof apiTokens.$inferSelect)['id']; userId?: (typeof apiTokens.$inferSelect)['userId']; name?: (typeof apiTokens.$inferSelect)['name'] }): Promise<(typeof apiTokens.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(apiTokens).where(and(
    filters.id === undefined ? undefined : eq(apiTokens.id, filters.id),
    filters.userId === undefined ? undefined : eq(apiTokens.userId, filters.userId),
    filters.name === undefined ? undefined : eq(apiTokens.name, filters.name),
  ));
}

export async function readDocuments({ database, ...filters }: WithDatabase & { id?: (typeof documents.$inferSelect)['id'] }): Promise<(typeof documents.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(documents).where(and(
    filters.id === undefined ? undefined : eq(documents.id, filters.id),
  ));
}

export async function readVersions({ database, ...filters }: WithDatabase & { id?: (typeof versions.$inferSelect)['id']; documentId?: (typeof versions.$inferSelect)['documentId']; versionNumber?: (typeof versions.$inferSelect)['versionNumber'] }): Promise<(typeof versions.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(versions).where(and(
    filters.id === undefined ? undefined : eq(versions.id, filters.id),
    filters.documentId === undefined ? undefined : eq(versions.documentId, filters.documentId),
    filters.versionNumber === undefined ? undefined : eq(versions.versionNumber, filters.versionNumber),
  ));
}

export async function readThreads({ database, ...filters }: WithDatabase & { id?: (typeof threads.$inferSelect)['id'] }): Promise<(typeof threads.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(threads).where(and(
    filters.id === undefined ? undefined : eq(threads.id, filters.id),
  ));
}

export async function readComments({ database, ...filters }: WithDatabase & { id?: (typeof comments.$inferSelect)['id']; threadId?: (typeof comments.$inferSelect)['threadId'] }): Promise<(typeof comments.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(comments).where(and(
    filters.id === undefined ? undefined : eq(comments.id, filters.id),
    filters.threadId === undefined ? undefined : eq(comments.threadId, filters.threadId),
  ));
}

export async function readEvents({ database, ...filters }: WithDatabase & { type?: (typeof events.$inferSelect)['type']; namespace?: (typeof events.$inferSelect)['namespace'] }): Promise<(typeof events.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(events).where(and(
    filters.type === undefined ? undefined : eq(events.type, filters.type),
    filters.namespace === undefined ? undefined : eq(events.namespace, filters.namespace),
  ));
}

export async function readDocumentViews({ database, ...filters }: WithDatabase & { documentId?: (typeof documentViews.$inferSelect)['documentId'] }): Promise<(typeof documentViews.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(documentViews).where(and(
    filters.documentId === undefined ? undefined : eq(documentViews.documentId, filters.documentId),
  ));
}

export async function readDocumentFolders({ database, ...filters }: WithDatabase & { userId?: (typeof documentFolders.$inferSelect)['userId'] }): Promise<(typeof documentFolders.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(documentFolders).where(and(
    filters.userId === undefined ? undefined : eq(documentFolders.userId, filters.userId),
  ));
}

export async function readCollaborators({ database, ...filters }: WithDatabase & { documentId?: (typeof documentCollaborators.$inferSelect)['documentId']; userId?: (typeof documentCollaborators.$inferSelect)['userId'] }): Promise<(typeof documentCollaborators.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(documentCollaborators).where(and(
    filters.documentId === undefined ? undefined : eq(documentCollaborators.documentId, filters.documentId),
    filters.userId === undefined ? undefined : eq(documentCollaborators.userId, filters.userId),
  ));
}

export async function readExternalViews({ database, ...filters }: WithDatabase & { recipientId?: (typeof externalViews.$inferSelect)['recipientId'] }): Promise<(typeof externalViews.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(externalViews).where(and(
    filters.recipientId === undefined ? undefined : eq(externalViews.recipientId, filters.recipientId),
  ));
}

export async function readOAuthGrants({ database, ...filters }: WithDatabase & { userId?: (typeof oauthGrants.$inferSelect)['userId']; clientId?: (typeof oauthGrants.$inferSelect)['clientId']; label?: (typeof oauthGrants.$inferSelect)['label'] }): Promise<(typeof oauthGrants.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(oauthGrants).where(and(
    filters.userId === undefined ? undefined : eq(oauthGrants.userId, filters.userId),
    filters.clientId === undefined ? undefined : eq(oauthGrants.clientId, filters.clientId),
    filters.label === undefined ? undefined : eq(oauthGrants.label, filters.label),
  ));
}

export async function readOAuthAuthorizationCodes({ database, ...filters }: WithDatabase & { codeHash?: (typeof oauthAuthorizationCodes.$inferSelect)['codeHash'] }): Promise<(typeof oauthAuthorizationCodes.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(oauthAuthorizationCodes).where(and(
    filters.codeHash === undefined ? undefined : eq(oauthAuthorizationCodes.codeHash, filters.codeHash),
  ));
}

export async function readOAuthAccessTokens({ database, ...filters }: WithDatabase & { userId?: (typeof oauthAccessTokens.$inferSelect)['userId']; tokenHash?: (typeof oauthAccessTokens.$inferSelect)['tokenHash'] }): Promise<(typeof oauthAccessTokens.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(oauthAccessTokens).where(and(
    filters.userId === undefined ? undefined : eq(oauthAccessTokens.userId, filters.userId),
    filters.tokenHash === undefined ? undefined : eq(oauthAccessTokens.tokenHash, filters.tokenHash),
  ));
}

export async function readOAuthRefreshTokens({ database, ...filters }: WithDatabase & { userId?: (typeof oauthRefreshTokens.$inferSelect)['userId']; familyId?: (typeof oauthRefreshTokens.$inferSelect)['familyId'] }): Promise<(typeof oauthRefreshTokens.$inferSelect)[]> {
  const { db } = internalsOf(database);
  refuseUndefinedFilters(filters);
  return await db.select().from(oauthRefreshTokens).where(and(
    filters.userId === undefined ? undefined : eq(oauthRefreshTokens.userId, filters.userId),
    filters.familyId === undefined ? undefined : eq(oauthRefreshTokens.familyId, filters.familyId),
  ));
}

export async function readOAuthConsentRequests({ database }: WithDatabase): Promise<(typeof oauthConsentRequests.$inferSelect)[]> {
  const { db } = internalsOf(database);
  return await db.select().from(oauthConsentRequests);
}

/** One-time codes for a recipient; unconsumedOnly keeps those not yet used. */
export async function readExternalOtps({
  database,
  recipientId,
  unconsumedOnly,
}: WithDatabase & { recipientId: string; unconsumedOnly?: boolean }): Promise<(typeof externalOtps.$inferSelect)[]> {
  const { db } = internalsOf(database);
  return await db
    .select()
    .from(externalOtps)
    .where(and(eq(externalOtps.recipientId, recipientId), unconsumedOnly ? isNull(externalOtps.consumedAt) : undefined));
}
