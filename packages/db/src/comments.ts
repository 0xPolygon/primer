import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';

import type { Provenance } from '@polygonlabs/primer-api-types';

import type { Visibility } from './documents.ts';
import type { EventAuthor } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { transactionWithRecords } from './records.ts';
import { comments, documents, threads, users, versions } from './schema.ts';

export type CommentRow = typeof comments.$inferSelect;

/** What the access rules read about the document a thread or comment belongs
 *  to: its id, owner and visibility, and whether it is deleted. */
export interface DocumentAccessContext {
  documentId: string;
  uploaderId: string;
  visibility: Visibility;
  deletedAt: Date | null;
}

/** A comment with its author's display name: the shape the comment lists show. */
export interface CommentWithAuthor {
  id: string;
  threadId: string;
  authorId: string;
  authorDisplayName: string;
  body: string;
  mentions: string[];
  createdAt: Date;
  updatedAt: Date | null;
  deletedAt: Date | null;
  via: Provenance | null;
}

/** The columns of a CommentWithAuthor, read from comments joined to users.
 *  Package-private: the threads module reads comments the same way. */
export const commentWithAuthorColumns = {
  id: comments.id,
  threadId: comments.threadId,
  authorId: comments.authorId,
  authorDisplayName: users.displayName,
  body: comments.body,
  mentions: comments.mentions,
  createdAt: comments.createdAt,
  updatedAt: comments.updatedAt,
  deletedAt: comments.deletedAt,
  via: comments.via,
};

/** A comment with its thread, version and document context: what the
 *  all-comments listing shows of it. */
export interface CommentInContext {
  id: string;
  threadId: string;
  versionId: string;
  versionNumber: number;
  documentId: string;
  documentTitle: string;
  authorId: string;
  authorDisplayName: string;
  body: string;
  mentions: string[];
  createdAt: Date;
  updatedAt: Date | null;
  deletedAt: Date | null;
  threadResolvedAt: Date | null;
  via: Provenance | null;
}

export interface CommentsModule {
  /** The access context of the comment's document, deleted or not; null when
   *  no comment has the id. */
  findDocumentAccess(params: { commentId: string }): Promise<DocumentAccessContext | null>;
  /** The comment row, deleted or not; null when no comment has the id. */
  findById(params: { commentId: string }): Promise<CommentRow | null>;
  /** The comment with its author's display name; null when no comment has
   *  the id. */
  findWithAuthorById(params: { commentId: string }): Promise<CommentWithAuthor | null>;
  /** The distinct authors of the thread's comments that are not deleted, in
   *  no particular order. */
  listLiveAuthorIds(params: { threadId: string }): Promise<string[]>;
  /** Adds the comment to the thread and records it; a resolved thread is
   *  reopened by the reply, and that is recorded like a reopen. */
  addReply(params: {
    commentId: string;
    threadId: string;
    documentId: string;
    body: string;
    mentions: string[];
    author: EventAuthor;
  }): Promise<void>;
  /** Writes the new body and mentions and records the edit. The update is by
   *  id alone and the record is written whether or not a row changed. */
  edit(params: {
    commentId: string;
    threadId: string;
    documentId: string;
    body: string;
    mentions: string[];
    updatedAt: Date;
    author: EventAuthor;
  }): Promise<void>;
  /** Marks the comment deleted at `at` and records it, unless it already is. */
  softDelete(params: { commentId: string; threadId: string; documentId: string; at: Date; author: EventAuthor }): Promise<void>;
  /** Clears the comment's deletion and records it, unless it is not deleted. */
  restore(params: { commentId: string; threadId: string; documentId: string; author: EventAuthor }): Promise<void>;
  /** One page of the comments, deleted ones included, on documents that are
   *  not deleted and that the user can read, ordered by (createdAt, id),
   *  newest first; 'mine' keeps only the user's own comments. The cursor is
   *  the id of the last comment of the previous page; 'invalid_cursor' when
   *  no comment has it. */
  listAllPage(params: {
    userId: string;
    scope: 'all' | 'mine';
    cursor?: string;
    limit: number;
  }): Promise<{ rows: CommentInContext[]; hasMore: boolean } | 'invalid_cursor'>;
}

export function createCommentsModule(internals: DatabaseInternals): CommentsModule {
  const { db } = internals;
  return {
    async findDocumentAccess({ commentId }) {
      const [row] = await db
        .select({
          documentId: documents.id,
          uploaderId: documents.uploaderId,
          visibility: documents.visibility,
          deletedAt: documents.deletedAt,
        })
        .from(comments)
        .innerJoin(threads, eq(threads.id, comments.threadId))
        .innerJoin(versions, eq(versions.id, threads.versionId))
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .where(eq(comments.id, commentId))
        .limit(1);
      return row ?? null;
    },

    async findById({ commentId }) {
      const [row] = await db.select().from(comments).where(eq(comments.id, commentId));
      return row ?? null;
    },

    async findWithAuthorById({ commentId }) {
      const [row] = await db
        .select(commentWithAuthorColumns)
        .from(comments)
        .innerJoin(users, eq(users.id, comments.authorId))
        .where(eq(comments.id, commentId));
      return row ?? null;
    },

    async listLiveAuthorIds({ threadId }) {
      const rows = await db
        .selectDistinct({ authorId: comments.authorId })
        .from(comments)
        .where(and(eq(comments.threadId, threadId), isNull(comments.deletedAt)));
      return rows.map((r) => r.authorId);
    },

    async addReply({ commentId, threadId, documentId, body, mentions, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          await tx.insert(comments).values({
            id: commentId,
            threadId,
            authorId: author.id,
            body,
            mentions,
            via: author.via,
          });
          record({ documentId, type: 'comment-created', payload: { threadId, commentId } });
          const reopened = await tx
            .update(threads)
            .set({ resolvedAt: null, resolvedBy: null, resolvedVia: null })
            .where(and(eq(threads.id, threadId), isNotNull(threads.resolvedAt)))
            .returning({ id: threads.id });
          if (reopened.length > 0) record({ documentId, type: 'thread-reopened', payload: { threadId } });
        },
      });
    },

    async edit({ commentId, threadId, documentId, body, mentions, updatedAt, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          await tx.update(comments).set({ body, mentions, updatedAt }).where(eq(comments.id, commentId));
          record({ documentId, type: 'comment-edited', payload: { threadId, commentId } });
        },
      });
    },

    async softDelete({ commentId, threadId, documentId, at, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const deleted = await tx
            .update(comments)
            .set({ deletedAt: at })
            .where(and(eq(comments.id, commentId), isNull(comments.deletedAt)))
            .returning({ id: comments.id });
          if (deleted.length > 0) record({ documentId, type: 'comment-deleted', payload: { threadId, commentId } });
        },
      });
    },

    async restore({ commentId, threadId, documentId, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const restored = await tx
            .update(comments)
            .set({ deletedAt: null })
            .where(and(eq(comments.id, commentId), isNotNull(comments.deletedAt)))
            .returning({ id: comments.id });
          if (restored.length > 0) record({ documentId, type: 'comment-restored', payload: { threadId, commentId } });
        },
      });
    },

    async listAllPage({ userId, scope, cursor, limit }) {
      if (cursor !== undefined) {
        const [cursorRow] = await db
          .select({ id: comments.id })
          .from(comments)
          .where(eq(comments.id, cursor))
          .limit(1);
        if (!cursorRow) return 'invalid_cursor';
      }

      // The cursor's created_at is read inside Postgres, not round-tripped
      // through a JS Date: a Date keeps milliseconds and the column keeps
      // microseconds, so comments written in the same millisecond as the
      // cursor would fall off the next page.
      const keyset =
        cursor !== undefined
          ? sql`(${comments.createdAt}, ${comments.id}) < ((SELECT cc.created_at FROM comments cc WHERE cc.id = ${cursor}::uuid), ${cursor}::uuid)`
          : undefined;
      const scopeFilter = scope === 'mine' ? eq(comments.authorId, userId) : undefined;
      // canRead filter: exclude comments on private docs the caller can't read.
      const canReadFilter = sql`(${documents.visibility} = 'org' OR ${documents.uploaderId} = ${userId} OR EXISTS (SELECT 1 FROM document_collaborators dc WHERE dc.document_id = ${documents.id} AND dc.user_id = ${userId}))`;

      const rows = await db
        .select({
          id: comments.id,
          threadId: comments.threadId,
          versionId: threads.versionId,
          versionNumber: versions.versionNumber,
          documentId: versions.documentId,
          documentTitle: documents.title,
          authorId: comments.authorId,
          authorDisplayName: users.displayName,
          body: comments.body,
          mentions: comments.mentions,
          createdAt: comments.createdAt,
          updatedAt: comments.updatedAt,
          deletedAt: comments.deletedAt,
          threadResolvedAt: threads.resolvedAt,
          via: comments.via,
        })
        .from(comments)
        .innerJoin(threads, eq(threads.id, comments.threadId))
        .innerJoin(versions, eq(versions.id, threads.versionId))
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .innerJoin(users, eq(users.id, comments.authorId))
        .where(and(isNull(documents.deletedAt), canReadFilter, scopeFilter, keyset))
        .orderBy(desc(comments.createdAt), desc(comments.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
    },
  };
}
