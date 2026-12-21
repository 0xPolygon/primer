import { sql } from 'drizzle-orm';

import type { Database } from '../create.ts';

import { internalsOf } from '../internal.ts';
import {
  users,
  apiTokens,
  sessions,
  documents,
  versions,
  documentCollaborators,
  threads,
  comments,
  documentViews,
  externalShares,
  externalRecipients,
  externalViews,
  oauthClients,
  oauthGrants,
  oauthAuthorizationCodes,
  oauthAccessTokens,
  oauthRefreshTokens,
  oauthConsentRequests,
} from '../schema.ts';

// Each seed writes rows with the columns a test chooses, in the table's own
// types, and nothing else: it records no event and applies no business rule.
// Use the production method instead wherever one has the effect the test needs.

interface WithDatabase {
  database: Database;
}

/** What to do when a seeded user's id already exists (the mock user is seeded by the test setup). */
export type UserConflict = 'ignore' | 'overwrite';

export type SeedUserParams = WithDatabase & typeof users.$inferInsert & { onConflict?: UserConflict };

export async function seedUserRows({
  database,
  rows,
  onConflict,
}: WithDatabase & { rows: (typeof users.$inferInsert)[]; onConflict?: UserConflict }): Promise<void> {
  const { db } = internalsOf(database);
  const insert = db.insert(users).values(rows);
  if (onConflict === 'ignore') {
    await insert.onConflictDoNothing();
  } else if (onConflict === 'overwrite') {
    await insert.onConflictDoUpdate({
      target: users.id,
      set: { email: sql`excluded.email`, displayName: sql`excluded.display_name` },
    });
  } else {
    await insert;
  }
}

export async function seedUserRow({ database, onConflict, ...row }: SeedUserParams): Promise<void> {
  await seedUserRows({ database, rows: [row], onConflict });
}

export type SeedApiTokenParams = WithDatabase & typeof apiTokens.$inferInsert;

export async function seedApiTokenRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof apiTokens.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(apiTokens).values(rows);
}

export async function seedApiTokenRow({ database, ...row }: SeedApiTokenParams): Promise<void> {
  await seedApiTokenRows({ database, rows: [row] });
}

export type SeedSessionParams = WithDatabase & typeof sessions.$inferInsert;

export async function seedSessionRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof sessions.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(sessions).values(rows);
}

export async function seedSessionRow({ database, ...row }: SeedSessionParams): Promise<void> {
  await seedSessionRows({ database, rows: [row] });
}

export type SeedDocumentParams = WithDatabase & typeof documents.$inferInsert;

export async function seedDocumentRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof documents.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(documents).values(rows);
}

export async function seedDocumentRow({ database, ...row }: SeedDocumentParams): Promise<void> {
  await seedDocumentRows({ database, rows: [row] });
}

export type SeedVersionParams = WithDatabase & typeof versions.$inferInsert;

export async function seedVersionRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof versions.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(versions).values(rows);
}

export async function seedVersionRow({ database, ...row }: SeedVersionParams): Promise<void> {
  await seedVersionRows({ database, rows: [row] });
}

export type SeedCollaboratorParams = WithDatabase & typeof documentCollaborators.$inferInsert;

export async function seedCollaboratorRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof documentCollaborators.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(documentCollaborators).values(rows);
}

export async function seedCollaboratorRow({ database, ...row }: SeedCollaboratorParams): Promise<void> {
  await seedCollaboratorRows({ database, rows: [row] });
}

export type SeedThreadParams = WithDatabase & typeof threads.$inferInsert;

export async function seedThreadRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof threads.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(threads).values(rows);
}

export async function seedThreadRow({ database, ...row }: SeedThreadParams): Promise<void> {
  await seedThreadRows({ database, rows: [row] });
}

export type SeedCommentParams = WithDatabase & typeof comments.$inferInsert;

export async function seedCommentRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof comments.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(comments).values(rows);
}

export async function seedCommentRow({ database, ...row }: SeedCommentParams): Promise<void> {
  await seedCommentRows({ database, rows: [row] });
}

export type SeedDocumentViewParams = WithDatabase & typeof documentViews.$inferInsert;

export async function seedDocumentViewRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof documentViews.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(documentViews).values(rows);
}

export async function seedDocumentViewRow({ database, ...row }: SeedDocumentViewParams): Promise<void> {
  await seedDocumentViewRows({ database, rows: [row] });
}

export type SeedExternalShareParams = WithDatabase & typeof externalShares.$inferInsert;

export async function seedExternalShareRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof externalShares.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(externalShares).values(rows);
}

export async function seedExternalShareRow({ database, ...row }: SeedExternalShareParams): Promise<void> {
  await seedExternalShareRows({ database, rows: [row] });
}

export type SeedExternalRecipientParams = WithDatabase & typeof externalRecipients.$inferInsert;

export async function seedExternalRecipientRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof externalRecipients.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(externalRecipients).values(rows);
}

export async function seedExternalRecipientRow({ database, ...row }: SeedExternalRecipientParams): Promise<void> {
  await seedExternalRecipientRows({ database, rows: [row] });
}

export type SeedExternalViewParams = WithDatabase & typeof externalViews.$inferInsert;

export async function seedExternalViewRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof externalViews.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(externalViews).values(rows);
}

export async function seedExternalViewRow({ database, ...row }: SeedExternalViewParams): Promise<void> {
  await seedExternalViewRows({ database, rows: [row] });
}

export type SeedOAuthClientParams = WithDatabase & typeof oauthClients.$inferInsert;

export async function seedOAuthClientRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof oauthClients.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthClients).values(rows);
}

export async function seedOAuthClientRow({ database, ...row }: SeedOAuthClientParams): Promise<void> {
  await seedOAuthClientRows({ database, rows: [row] });
}

export type SeedOAuthGrantParams = WithDatabase & typeof oauthGrants.$inferInsert;

export async function seedOAuthGrantRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof oauthGrants.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthGrants).values(rows);
}

export async function seedOAuthGrantRow({ database, ...row }: SeedOAuthGrantParams): Promise<void> {
  await seedOAuthGrantRows({ database, rows: [row] });
}

export type SeedOAuthAuthorizationCodeParams = WithDatabase & typeof oauthAuthorizationCodes.$inferInsert;

export async function seedOAuthAuthorizationCodeRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof oauthAuthorizationCodes.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthAuthorizationCodes).values(rows);
}

export async function seedOAuthAuthorizationCodeRow({ database, ...row }: SeedOAuthAuthorizationCodeParams): Promise<void> {
  await seedOAuthAuthorizationCodeRows({ database, rows: [row] });
}

export type SeedOAuthAccessTokenParams = WithDatabase & typeof oauthAccessTokens.$inferInsert;

export async function seedOAuthAccessTokenRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof oauthAccessTokens.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthAccessTokens).values(rows);
}

export async function seedOAuthAccessTokenRow({ database, ...row }: SeedOAuthAccessTokenParams): Promise<void> {
  await seedOAuthAccessTokenRows({ database, rows: [row] });
}

export type SeedOAuthRefreshTokenParams = WithDatabase & typeof oauthRefreshTokens.$inferInsert;

export async function seedOAuthRefreshTokenRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof oauthRefreshTokens.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthRefreshTokens).values(rows);
}

export async function seedOAuthRefreshTokenRow({ database, ...row }: SeedOAuthRefreshTokenParams): Promise<void> {
  await seedOAuthRefreshTokenRows({ database, rows: [row] });
}

export type SeedOAuthConsentRequestParams = WithDatabase & typeof oauthConsentRequests.$inferInsert;

export async function seedOAuthConsentRequestRows({
  database,
  rows,
}: WithDatabase & { rows: (typeof oauthConsentRequests.$inferInsert)[] }): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthConsentRequests).values(rows);
}

export async function seedOAuthConsentRequestRow({ database, ...row }: SeedOAuthConsentRequestParams): Promise<void> {
  await seedOAuthConsentRequestRows({ database, rows: [row] });
}

/** The same client row, left alone if a client with this clientId exists already. */
export async function seedOAuthClientIfMissing({
  database,
  ...row
}: SeedOAuthClientParams): Promise<void> {
  const { db } = internalsOf(database);
  await db.insert(oauthClients).values(row).onConflictDoNothing({ target: oauthClients.clientId });
}
