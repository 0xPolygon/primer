import { timingSafeEqual } from 'node:crypto';

import { and, count, desc, eq, gt, inArray, isNull, lt, max, sql } from 'drizzle-orm';

import type { EventAuthor } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { transactionWithRecords } from './records.ts';
import {
  documents,
  externalOtps,
  externalRecipients,
  externalShares,
  externalViewerSessions,
  externalViews,
  versions,
} from './schema.ts';

/** A live viewer session with everything its chain resolves to. */
export interface ViewerSessionLookup {
  sessionId: string;
  recipient: { id: string; email: string; firstViewedAt: Date | null; addedBy: string };
  share: { id: string; documentId: string; publishedVersionId: string | null };
  document: { id: string; title: string };
}

/** The document's unrevoked share. */
export interface ActiveShare {
  id: string;
  shareToken: string;
  publishedVersionId: string | null;
  createdAt: Date;
}

/** A recipient of a share, revoked ones included, with how often and when
 *  they last viewed it. */
export interface RecipientWithViewStats {
  id: string;
  email: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  firstViewedAt: Date | null;
  viewCount: number;
  lastViewedAt: Date | null;
}

/** One view of a share's published content. */
export interface ShareView {
  id: string;
  email: string;
  versionNumber: number;
  viewedAt: Date;
}

export interface ExternalSharesModule {
  /** True when the document has a share that is not revoked. */
  hasActiveShare(params: { documentId: string }): Promise<boolean>;

  /** The recipient with exactly this email on the share with
   *  this token, while the recipient is unrevoked and unexpired (on the
   *  database clock), the share unrevoked and its document not deleted; null
   *  otherwise. */
  findActiveRecipient(params: { shareToken: string; email: string }): Promise<{ recipientId: string } | null>;
  /** In one transaction: marks every unconsumed code of the recipient
   *  consumed at `consumedAt`, then stores the new code's hash. */
  issueOtp(params: { id: string; recipientId: string; codeHash: string; consumedAt: Date; expiresAt: Date }): Promise<void>;
  /**
   * Charges an attempt to every live code of the recipient (unconsumed,
   * unexpired on the database clock, under `maxAttempts`) in ONE statement,
   * BEFORE comparing, so concurrent guesses can never exceed the cap. Then
   * compares the first charged code's hash with `codeHash` in constant time
   * and, on a match, marks that code consumed at `consumedAt` in a second
   * statement. No transaction holds the two statements together. True only
   * on a match.
   */
  verifyOtp(params: { recipientId: string; codeHash: string; maxAttempts: number; consumedAt: Date }): Promise<boolean>;
  /** Stores a viewer session whose id and expiry the caller chose. */
  createViewerSession(params: { id: string; recipientId: string; expiresAt: Date; userAgent: string | null }): Promise<void>;
  /** The whole chain checked in one statement: the session unexpired, the
   *  recipient unrevoked and unexpired (both on the database clock), the
   *  share matching the token and unrevoked, the document not deleted. Null
   *  when any link is broken. */
  lookupViewerSession(params: { sessionId: string; shareToken: string }): Promise<ViewerSessionLookup | null>;
  deleteSessionsForRecipient(params: { recipientId: string }): Promise<void>;
  /** Deletes the sessions of every recipient of the share. */
  deleteSessionsForShare(params: { shareId: string }): Promise<void>;
  /** Stores one view; viewed_at is the database's now(). */
  recordView(params: { id: string; recipientId: string; versionId: string; ip: string; userAgent: string | null }): Promise<void>;
  /** Sets the recipient's first view to now (on the database clock) unless
   *  it is set; true only for the call that set it. */
  markRecipientFirstViewed(params: { recipientId: string }): Promise<boolean>;

  /** The document's unrevoked share; null when it has none. */
  findActiveByDocument(params: { documentId: string }): Promise<ActiveShare | null>;
  /** Every recipient of the share, revoked ones included, oldest first. */
  listRecipientsWithViewStats(params: { shareId: string }): Promise<RecipientWithViewStats[]>;
  /** Stores a share whose id and token the caller chose, and records it. */
  createShare(params: { id: string; documentId: string; shareToken: string; createdBy: string; author: EventAuthor }): Promise<void>;
  /** Marks the share revoked at `revokedAt` and records it, unless it
   *  already is. */
  revokeShare(params: { shareId: string; documentId: string; revokedAt: Date; author: EventAuthor }): Promise<void>;
  /** The share's recipient with this email, revoked or not; null when none. */
  findRecipientByEmail(params: { shareId: string; email: string }): Promise<{ id: string; revokedAt: Date | null } | null>;
  /** Adds the recipient and records it. With `reinstate`, the existing
   *  recipient row with `recipientId` is unrevoked with the new expiry and
   *  adder; otherwise a new row with that id is stored. */
  addRecipient(params: {
    recipientId: string;
    shareId: string;
    documentId: string;
    email: string;
    addedBy: string;
    expiresAt: Date;
    reinstate: boolean;
    author: EventAuthor;
  }): Promise<void>;
  /** Marks the share's unrevoked recipient revoked at `revokedAt` and
   *  records it; false when the share has no such recipient. */
  removeRecipient(params: {
    recipientId: string;
    shareId: string;
    documentId: string;
    revokedAt: Date;
    author: EventAuthor;
  }): Promise<boolean>;
  /** The version with this id when it belongs to the document; null
   *  otherwise. */
  findPublishableVersion(params: { versionId: string; documentId: string }): Promise<{ id: string; versionNumber: number } | null>;
  /** Points the share at the version and records it. The share is not
   *  checked for revocation. */
  publishVersion(params: {
    shareId: string;
    documentId: string;
    versionId: string;
    versionNumber: number;
    author: EventAuthor;
  }): Promise<void>;
  /** The share's views, revoked recipients' included, newest first, at most
   *  `limit`, and the count of all of them: two statements, as two reads. */
  listViews(params: { shareId: string; limit: number }): Promise<{ views: ShareView[]; total: number }>;
}

/** Constant-time comparison of two sha-256 hex digests. */
function hashesEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function createExternalSharesModule(internals: DatabaseInternals): ExternalSharesModule {
  const { db } = internals;
  return {
    async hasActiveShare({ documentId }) {
      const rows = await db
        .select({ id: externalShares.id })
        .from(externalShares)
        .where(and(eq(externalShares.documentId, documentId), isNull(externalShares.revokedAt)))
        .limit(1);
      return rows.length > 0;
    },

    async findActiveRecipient({ shareToken, email }) {
      const [row] = await db
        .select({ recipientId: externalRecipients.id })
        .from(externalRecipients)
        .innerJoin(externalShares, eq(externalShares.id, externalRecipients.shareId))
        .innerJoin(documents, eq(documents.id, externalShares.documentId))
        .where(
          and(
            eq(externalShares.shareToken, shareToken),
            isNull(externalShares.revokedAt),
            isNull(documents.deletedAt),
            eq(externalRecipients.email, email),
            isNull(externalRecipients.revokedAt),
            gt(externalRecipients.expiresAt, sql`now()`),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async issueOtp({ id, recipientId, codeHash, consumedAt, expiresAt }) {
      await db.transaction(async (tx) => {
        await tx
          .update(externalOtps)
          .set({ consumedAt })
          .where(and(eq(externalOtps.recipientId, recipientId), isNull(externalOtps.consumedAt)));
        await tx.insert(externalOtps).values({ id, recipientId, codeHash, expiresAt });
      });
    },

    async verifyOtp({ recipientId, codeHash, maxAttempts, consumedAt }) {
      const rows = await db
        .update(externalOtps)
        .set({ attemptCount: sql`${externalOtps.attemptCount} + 1` })
        .where(
          and(
            eq(externalOtps.recipientId, recipientId),
            isNull(externalOtps.consumedAt),
            gt(externalOtps.expiresAt, sql`now()`),
            lt(externalOtps.attemptCount, maxAttempts),
          ),
        )
        .returning({ id: externalOtps.id, codeHash: externalOtps.codeHash });
      const otp = rows[0];
      if (!otp) return false;
      if (!hashesEqual(otp.codeHash, codeHash)) return false;
      await db.update(externalOtps).set({ consumedAt }).where(eq(externalOtps.id, otp.id));
      return true;
    },

    async createViewerSession({ id, recipientId, expiresAt, userAgent }) {
      await db.insert(externalViewerSessions).values({ id, recipientId, expiresAt, userAgent });
    },

    async lookupViewerSession({ sessionId, shareToken }) {
      const [row] = await db
        .select({
          sessionId: externalViewerSessions.id,
          recipientId: externalRecipients.id,
          email: externalRecipients.email,
          firstViewedAt: externalRecipients.firstViewedAt,
          addedBy: externalRecipients.addedBy,
          shareId: externalShares.id,
          documentId: externalShares.documentId,
          publishedVersionId: externalShares.publishedVersionId,
          docId: documents.id,
          title: documents.title,
        })
        .from(externalViewerSessions)
        .innerJoin(externalRecipients, eq(externalRecipients.id, externalViewerSessions.recipientId))
        .innerJoin(externalShares, eq(externalShares.id, externalRecipients.shareId))
        .innerJoin(documents, eq(documents.id, externalShares.documentId))
        .where(
          and(
            eq(externalViewerSessions.id, sessionId),
            gt(externalViewerSessions.expiresAt, sql`now()`),
            isNull(externalRecipients.revokedAt),
            gt(externalRecipients.expiresAt, sql`now()`),
            eq(externalShares.shareToken, shareToken),
            isNull(externalShares.revokedAt),
            isNull(documents.deletedAt),
          ),
        )
        .limit(1);
      if (!row) return null;
      return {
        sessionId: row.sessionId,
        recipient: { id: row.recipientId, email: row.email, firstViewedAt: row.firstViewedAt, addedBy: row.addedBy },
        share: { id: row.shareId, documentId: row.documentId, publishedVersionId: row.publishedVersionId },
        document: { id: row.docId, title: row.title },
      };
    },

    async deleteSessionsForRecipient({ recipientId }) {
      await db.delete(externalViewerSessions).where(eq(externalViewerSessions.recipientId, recipientId));
    },

    async deleteSessionsForShare({ shareId }) {
      await db
        .delete(externalViewerSessions)
        .where(
          inArray(
            externalViewerSessions.recipientId,
            db.select({ id: externalRecipients.id }).from(externalRecipients).where(eq(externalRecipients.shareId, shareId)),
          ),
        );
    },

    async recordView({ id, recipientId, versionId, ip, userAgent }) {
      await db.insert(externalViews).values({ id, recipientId, versionId, ip, userAgent });
    },

    async markRecipientFirstViewed({ recipientId }) {
      const updated = await db
        .update(externalRecipients)
        .set({ firstViewedAt: sql`now()` })
        .where(and(eq(externalRecipients.id, recipientId), isNull(externalRecipients.firstViewedAt)))
        .returning({ id: externalRecipients.id });
      return updated.length > 0;
    },

    async findActiveByDocument({ documentId }) {
      const [row] = await db
        .select({
          id: externalShares.id,
          shareToken: externalShares.shareToken,
          publishedVersionId: externalShares.publishedVersionId,
          createdAt: externalShares.createdAt,
        })
        .from(externalShares)
        .where(and(eq(externalShares.documentId, documentId), isNull(externalShares.revokedAt)));
      return row ?? null;
    },

    async listRecipientsWithViewStats({ shareId }) {
      return db
        .select({
          id: externalRecipients.id,
          email: externalRecipients.email,
          createdAt: externalRecipients.createdAt,
          expiresAt: externalRecipients.expiresAt,
          revokedAt: externalRecipients.revokedAt,
          firstViewedAt: externalRecipients.firstViewedAt,
          viewCount: count(externalViews.id),
          lastViewedAt: max(externalViews.viewedAt),
        })
        .from(externalRecipients)
        .leftJoin(externalViews, eq(externalViews.recipientId, externalRecipients.id))
        .where(eq(externalRecipients.shareId, shareId))
        .groupBy(externalRecipients.id)
        .orderBy(externalRecipients.createdAt);
    },

    async createShare({ id, documentId, shareToken, createdBy, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          await tx.insert(externalShares).values({ id, documentId, shareToken, createdBy });
          record({ documentId, type: 'external-share-created', payload: { shareId: id } });
        },
      });
    },

    async revokeShare({ shareId, documentId, revokedAt, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const revoked = await tx
            .update(externalShares)
            .set({ revokedAt })
            .where(and(eq(externalShares.id, shareId), isNull(externalShares.revokedAt)))
            .returning({ id: externalShares.id });
          if (revoked.length > 0) record({ documentId, type: 'external-share-revoked', payload: { shareId } });
        },
      });
    },

    async findRecipientByEmail({ shareId, email }) {
      const [row] = await db
        .select({ id: externalRecipients.id, revokedAt: externalRecipients.revokedAt })
        .from(externalRecipients)
        .where(and(eq(externalRecipients.shareId, shareId), eq(externalRecipients.email, email)));
      return row ?? null;
    },

    async addRecipient({ recipientId, shareId, documentId, email, addedBy, expiresAt, reinstate, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          if (reinstate) {
            // Re-adding a previously revoked email: un-revoke with a fresh expiry.
            await tx
              .update(externalRecipients)
              .set({ revokedAt: null, expiresAt, addedBy })
              .where(eq(externalRecipients.id, recipientId));
          } else {
            await tx.insert(externalRecipients).values({ id: recipientId, shareId, email, addedBy, expiresAt });
          }
          record({ documentId, type: 'external-recipient-added', payload: { shareId, recipientId, email } });
        },
      });
    },

    async removeRecipient({ recipientId, shareId, documentId, revokedAt, author }) {
      return transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const [revoked] = await tx
            .update(externalRecipients)
            .set({ revokedAt })
            .where(
              and(
                eq(externalRecipients.id, recipientId),
                eq(externalRecipients.shareId, shareId), // recipient must belong to THIS doc's share
                isNull(externalRecipients.revokedAt),
              ),
            )
            .returning({ id: externalRecipients.id, email: externalRecipients.email });
          if (!revoked) return false;
          record({
            documentId,
            type: 'external-recipient-removed',
            payload: { shareId, recipientId, email: revoked.email },
          });
          return true;
        },
      });
    },

    async findPublishableVersion({ versionId, documentId }) {
      const [row] = await db
        .select({ id: versions.id, versionNumber: versions.versionNumber })
        .from(versions)
        .where(and(eq(versions.id, versionId), eq(versions.documentId, documentId)));
      return row ?? null;
    },

    async publishVersion({ shareId, documentId, versionId, versionNumber, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          await tx.update(externalShares).set({ publishedVersionId: versionId }).where(eq(externalShares.id, shareId));
          record({
            documentId,
            versionId,
            type: 'external-share-published',
            payload: { shareId, versionNumber },
          });
        },
      });
    },

    async listViews({ shareId, limit }) {
      const views = await db
        .select({
          id: externalViews.id,
          email: externalRecipients.email,
          versionNumber: versions.versionNumber,
          viewedAt: externalViews.viewedAt,
        })
        .from(externalViews)
        .innerJoin(externalRecipients, eq(externalRecipients.id, externalViews.recipientId))
        .innerJoin(versions, eq(versions.id, externalViews.versionId))
        .where(eq(externalRecipients.shareId, shareId))
        .orderBy(desc(externalViews.viewedAt))
        .limit(limit);
      const [counted] = await db
        .select({ total: count() })
        .from(externalViews)
        .innerJoin(externalRecipients, eq(externalRecipients.id, externalViews.recipientId))
        .where(eq(externalRecipients.shareId, shareId));
      return { views, total: counted?.total ?? 0 };
    },
  };
}
