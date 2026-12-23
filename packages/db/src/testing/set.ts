import { eq, sql } from 'drizzle-orm';

import type { Database } from '../create.ts';

import { internalsOf } from '../internal.ts';
import {
  comments,
  documents,
  externalOtps,
  externalRecipients,
  externalShares,
  externalViewerSessions,
  oauthGrants,
  sessions,
  threads,
  users,
} from '../schema.ts';

// Each setter changes the columns a test needs to put a row in a state the
// application's own methods cannot reach in one step (back-dated, expired,
// revoked). A string time is a timestamp with its full precision, cast in the database.

interface WithDatabase {
  database: Database;
}

export async function setDocumentDeletedAt({
  database,
  documentId,
  deletedAt,
}: WithDatabase & { documentId: string; deletedAt: Date | null }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(documents).set({ deletedAt }).where(eq(documents.id, documentId));
}

export async function setDocumentVisibility({
  database,
  documentId,
  visibility,
}: WithDatabase & { documentId: string; visibility: (typeof documents.$inferSelect)['visibility'] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(documents).set({ visibility }).where(eq(documents.id, documentId));
}

export async function setDocumentCreatedAt({
  database,
  documentId,
  createdAt,
}: WithDatabase & { documentId: string; createdAt: string }): Promise<void> {
  const { db } = internalsOf(database);
  await db
    .update(documents)
    .set({ createdAt: sql`${createdAt}::timestamptz` })
    .where(eq(documents.id, documentId));
}

export async function setCommentDeletedAt({
  database,
  commentId,
  deletedAt,
}: WithDatabase & { commentId: string; deletedAt: Date | null }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(comments).set({ deletedAt }).where(eq(comments.id, commentId));
}

export async function setCommentCreatedAt({
  database,
  commentId,
  createdAt,
}: WithDatabase & { commentId: string; createdAt: string }): Promise<void> {
  const { db } = internalsOf(database);
  await db
    .update(comments)
    .set({ createdAt: sql`${createdAt}::timestamptz` })
    .where(eq(comments.id, commentId));
}

export async function setThreadResolved({
  database,
  threadId,
  resolvedAt,
  resolvedBy,
}: WithDatabase & { threadId: string; resolvedAt: Date; resolvedBy: string }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(threads).set({ resolvedAt, resolvedBy }).where(eq(threads.id, threadId));
}

export async function setUserServiceAccount({
  database,
  userId,
  isServiceAccount,
}: WithDatabase & { userId: string; isServiceAccount: boolean }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(users).set({ isServiceAccount }).where(eq(users.id, userId));
}

export async function setUserProfile({
  database,
  userId,
  email,
  displayName,
}: WithDatabase & { userId: string; email: string; displayName: string }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(users).set({ email, displayName }).where(eq(users.id, userId));
}

export async function setSessionExpiresAt({
  database,
  sessionId,
  expiresAt,
}: WithDatabase & { sessionId: string; expiresAt: Date }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(sessions).set({ expiresAt }).where(eq(sessions.id, sessionId));
}

export async function setOAuthGrantLabel({
  database,
  grantId,
  label,
}: WithDatabase & { grantId: string; label: string }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(oauthGrants).set({ label }).where(eq(oauthGrants.id, grantId));
}

export async function setExternalOtpExpiresAt({
  database,
  recipientId,
  expiresAt,
}: WithDatabase & { recipientId: string; expiresAt: Date }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(externalOtps).set({ expiresAt }).where(eq(externalOtps.recipientId, recipientId));
}

export async function setViewerSessionExpiresAt({
  database,
  sessionId,
  expiresAt,
}: WithDatabase & { sessionId: string; expiresAt: Date }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(externalViewerSessions).set({ expiresAt }).where(eq(externalViewerSessions.id, sessionId));
}

export async function setRecipientTimes({
  database,
  recipientId,
  revokedAt,
  expiresAt,
}: WithDatabase & { recipientId: string; revokedAt?: Date | null; expiresAt?: Date }): Promise<void> {
  const { db } = internalsOf(database);
  await db.update(externalRecipients).set({ revokedAt, expiresAt }).where(eq(externalRecipients.id, recipientId));
}

/** Revokes a share, found by its id or by its URL token. */
export async function setShareRevokedAt({
  database,
  shareId,
  shareToken,
  revokedAt,
}: WithDatabase & { shareId?: string; shareToken?: string; revokedAt: Date | null }): Promise<void> {
  // With neither the update would match no share and change nothing, silently.
  const where =
    shareId !== undefined
      ? eq(externalShares.id, shareId)
      : shareToken !== undefined
        ? eq(externalShares.shareToken, shareToken)
        : null;
  if (where === null) throw new Error('setShareRevokedAt needs a shareId or a shareToken');
  const { db } = internalsOf(database);
  await db.update(externalShares).set({ revokedAt }).where(where);
}
