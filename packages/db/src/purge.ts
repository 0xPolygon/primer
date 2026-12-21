import { and, asc, eq, sql } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { apiTokens, documents, oauthConsentRequests, sessions, versions } from './schema.ts';

export interface PurgeModule {
  /** Ids of documents soft-deleted more than `restoreWindowDays` ago by the
   *  database clock, oldest deletion first. */
  listExpiredDocumentIds(params: { restoreWindowDays: number }): Promise<string[]>;
  /** The document's versions and where their content is stored. */
  listVersionStorageKeys(params: { documentId: string }): Promise<{ id: string; storageKey: string }[]>;
  /** Deletes the document row; the foreign keys cascade to its versions,
   *  threads, comments and views. It does not check that the document is
   *  still deleted. */
  hardDeleteDocument(params: { documentId: string }): Promise<void>;
  /** Deletes sessions that expired more than `graceDays` ago; how many. */
  deleteExpiredSessions(params: { graceDays: number }): Promise<number>;
  /** Deletes keys that have expired and were either revoked more than
   *  `graceDays` ago or expired more than `graceDays` ago; how many. */
  deleteExpiredApiTokens(params: { graceDays: number }): Promise<number>;
  /** Deletes expired consent requests; how many. */
  deleteExpiredConsentRequests(): Promise<number>;
}

export function createPurgeModule({ db }: DatabaseInternals): PurgeModule {
  return {
    async listExpiredDocumentIds({ restoreWindowDays }) {
      const rows = await db
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            sql`${documents.deletedAt} IS NOT NULL`,
            sql`${documents.deletedAt} < now() - make_interval(days => ${restoreWindowDays})`,
          ),
        )
        .orderBy(asc(documents.deletedAt));
      return rows.map((r) => r.id);
    },

    async listVersionStorageKeys({ documentId }) {
      return db
        .select({ id: versions.id, storageKey: versions.storageKey })
        .from(versions)
        .where(eq(versions.documentId, documentId));
    },

    async hardDeleteDocument({ documentId }) {
      await db.delete(documents).where(eq(documents.id, documentId));
    },

    async deleteExpiredSessions({ graceDays }) {
      const result = await db
        .delete(sessions)
        .where(sql`${sessions.expiresAt} < now() - make_interval(days => ${graceDays})`);
      return result.count;
    },

    async deleteExpiredApiTokens({ graceDays }) {
      const result = await db.delete(apiTokens).where(sql`
        ${apiTokens.expiresAt} IS NOT NULL AND ${apiTokens.expiresAt} < now()
          AND (
            (${apiTokens.revokedAt} IS NOT NULL AND ${apiTokens.revokedAt} < now() - make_interval(days => ${graceDays}))
            OR ${apiTokens.expiresAt} < now() - make_interval(days => ${graceDays})
          )
      `);
      return result.count;
    },

    async deleteExpiredConsentRequests() {
      const result = await db
        .delete(oauthConsentRequests)
        .where(sql`${oauthConsentRequests.expiresAt} < now()`);
      return result.count;
    },
  };
}
