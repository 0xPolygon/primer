import { and, count, countDistinct, desc, eq, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { AnchorData, Provenance } from '@polygonlabs/primer-api-types';

import type { CommentWithAuthor, DocumentAccessContext } from './comments.ts';
import type { EventAuthor } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { commentWithAuthorColumns } from './comments.ts';
import { transactionWithRecords } from './records.ts';
import { comments, documents, threads, users, versions } from './schema.ts';

/** A thread with the display name of the user who resolved it. */
export interface ThreadWithResolver {
  id: string;
  versionId: string;
  anchor: AnchorData;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolvedByDisplayName: string | null;
  resolvedVia: Provenance | null;
  createdAt: Date;
}

/** What the comment lists' ETag is made from: the latest change to any
 *  thread or comment on the version, and the counts. */
export interface VersionCommentStamp {
  /** The latest creation, resolution, edit or deletion; the epoch when the
   *  version has no thread. Millisecond precision, as a Date holds it. */
  maxTs: Date;
  threadCount: number;
  commentCount: number;
}

export interface ThreadsModule {
  /** The access context of the version's document, deleted or not; null when
   *  no version has the id. */
  findDocumentAccessByVersionId(params: { versionId: string }): Promise<DocumentAccessContext | null>;
  /** The access context of the thread's document, deleted or not; null when
   *  no thread has the id. */
  findDocumentAccess(params: { threadId: string }): Promise<DocumentAccessContext | null>;
  getVersionCommentStamp(params: { versionId: string }): Promise<VersionCommentStamp>;
  /** The thread and all its comments, tombstones included, oldest first; null
   *  when no thread has the id. Two reads. */
  findWithComments(params: {
    threadId: string;
  }): Promise<{ thread: ThreadWithResolver; comments: CommentWithAuthor[] } | null>;
  /** The version's threads, oldest first, and all their comments, oldest
   *  first. Two reads; the second is skipped when there is no thread. */
  listWithComments(params: {
    versionId: string;
  }): Promise<{ threads: ThreadWithResolver[]; comments: CommentWithAuthor[] }>;
  /** The threads of every listed version, oldest first, and all their
   *  comments, oldest first. Two reads; the second is skipped when there is
   *  no thread. */
  listWithCommentsByVersionIds(params: {
    versionIds: string[];
  }): Promise<{ threads: ThreadWithResolver[]; comments: CommentWithAuthor[] }>;
  /** The version's number, its document's latest version number, and what a
   *  new-thread notification names; null when no version has the id. */
  findPostingContext(params: { versionId: string }): Promise<{
    versionNumber: number;
    latestVersionNumber: number | null;
    versionId: string;
    documentId: string;
    documentTitle: string;
    uploaderId: string;
  } | null>;
  /** The thread's document owner and the author of its oldest comment
   *  (deleted or not; null when it has none); null when no thread has the id. */
  findMutationAuthority(params: {
    threadId: string;
  }): Promise<{ uploaderId: string; firstAuthorId: string | null } | null>;
  /** What a comment notification names about the thread; null when no thread
   *  has the id. */
  findNotificationContext(params: { threadId: string }): Promise<{
    documentId: string;
    documentTitle: string;
    uploaderId: string;
    versionId: string;
    versionNumber: number;
  } | null>;
  /** Writes a thread and its opening comment and records the creation.
   *  With `onlyIfLatest`, writes nothing and answers 'not_latest' when
   *  `versionId` is no longer the document's newest version; that check is
   *  a plain read in the same transaction, not a lock. */
  createThread(params: {
    threadId: string;
    commentId: string;
    documentId: string;
    versionId: string;
    anchor: AnchorData;
    body: string;
    mentions: string[];
    onlyIfLatest: boolean;
    author: EventAuthor;
  }): Promise<'ok' | 'not_latest'>;
  /** Marks the thread resolved at `resolvedAt` by the author and records it,
   *  unless it already is. */
  resolve(params: { threadId: string; documentId: string; resolvedAt: Date; author: EventAuthor }): Promise<void>;
  /** Clears the thread's resolution and records it, unless it is open. */
  reopen(params: { threadId: string; documentId: string; author: EventAuthor }): Promise<void>;
}

const threadWithResolverColumns = {
  id: threads.id,
  versionId: threads.versionId,
  anchor: threads.anchor,
  resolvedAt: threads.resolvedAt,
  resolvedBy: threads.resolvedBy,
  resolvedByDisplayName: users.displayName,
  resolvedVia: threads.resolvedVia,
  createdAt: threads.createdAt,
};

const documentAccessColumns = {
  documentId: documents.id,
  uploaderId: documents.uploaderId,
  visibility: documents.visibility,
  deletedAt: documents.deletedAt,
};

/** Decodes a timestamptz computed column. The driver hands a raw timestamptz
 *  over as the server's text, which is parsed the way the timestamp columns
 *  parse it (new Date(text)), keeping milliseconds. */
function decodeTimestamp(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value !== 'string') {
    throw new Error(`expected a timestamp column value, got ${typeof value}`);
  }
  return new Date(value);
}

/** Decodes a text computed column that may be NULL. */
function decodeNullableText(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(`expected a text column value, got ${typeof value}`);
  }
  return value;
}

export function createThreadsModule(internals: DatabaseInternals): ThreadsModule {
  const { db } = internals;
  return {
    async findDocumentAccessByVersionId({ versionId }) {
      const [row] = await db
        .select(documentAccessColumns)
        .from(versions)
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .where(eq(versions.id, versionId))
        .limit(1);
      return row ?? null;
    },

    async findDocumentAccess({ threadId }) {
      const [row] = await db
        .select(documentAccessColumns)
        .from(threads)
        .innerJoin(versions, eq(versions.id, threads.versionId))
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .where(eq(threads.id, threadId))
        .limit(1);
      return row ?? null;
    },

    async getVersionCommentStamp({ versionId }) {
      // An aggregate with no GROUP BY: always one row. GREATEST ignores NULLs;
      // the epoch stands in when the version has no thread.
      const [row] = await db
        .select({
          maxTs: sql`COALESCE(GREATEST(
            MAX(${threads.createdAt}), MAX(${threads.resolvedAt}),
            MAX(${comments.createdAt}), MAX(${comments.updatedAt}), MAX(${comments.deletedAt})
          ), 'epoch'::timestamptz)`.mapWith(decodeTimestamp),
          threadCount: countDistinct(threads.id),
          commentCount: count(comments.id),
        })
        .from(threads)
        .leftJoin(comments, eq(comments.threadId, threads.id))
        .where(eq(threads.versionId, versionId));
      if (!row) throw new Error('the comment stamp aggregate returned no row');
      return row;
    },

    async findWithComments({ threadId }) {
      const [thread] = await db
        .select(threadWithResolverColumns)
        .from(threads)
        .leftJoin(users, eq(users.id, threads.resolvedBy))
        .where(eq(threads.id, threadId));
      if (!thread) return null;
      const threadComments = await db
        .select(commentWithAuthorColumns)
        .from(comments)
        .innerJoin(users, eq(users.id, comments.authorId))
        .where(eq(comments.threadId, threadId))
        .orderBy(comments.createdAt);
      return { thread, comments: threadComments };
    },

    async listWithComments({ versionId }) {
      const threadRows = await db
        .select(threadWithResolverColumns)
        .from(threads)
        .leftJoin(users, eq(users.id, threads.resolvedBy))
        .where(eq(threads.versionId, versionId))
        .orderBy(threads.createdAt);
      if (threadRows.length === 0) return { threads: threadRows, comments: [] };
      const commentRows = await db
        .select(commentWithAuthorColumns)
        .from(comments)
        .innerJoin(users, eq(users.id, comments.authorId))
        .where(
          inArray(
            comments.threadId,
            threadRows.map((t) => t.id),
          ),
        )
        .orderBy(comments.createdAt);
      return { threads: threadRows, comments: commentRows };
    },

    async listWithCommentsByVersionIds({ versionIds }) {
      const threadRows = await db
        .select(threadWithResolverColumns)
        .from(threads)
        .leftJoin(users, eq(users.id, threads.resolvedBy))
        .where(inArray(threads.versionId, versionIds))
        .orderBy(threads.createdAt);
      if (threadRows.length === 0) return { threads: threadRows, comments: [] };
      const commentRows = await db
        .select(commentWithAuthorColumns)
        .from(comments)
        .innerJoin(users, eq(users.id, comments.authorId))
        .where(
          inArray(
            comments.threadId,
            threadRows.map((t) => t.id),
          ),
        )
        .orderBy(comments.createdAt);
      return { threads: threadRows, comments: commentRows };
    },

    async findPostingContext({ versionId }) {
      const latest = alias(versions, 'v2');
      const [row] = await db
        .select({
          latestVersionNumber: max(latest.versionNumber),
          versionNumber: versions.versionNumber,
          versionId: versions.id,
          documentId: documents.id,
          documentTitle: documents.title,
          uploaderId: documents.uploaderId,
        })
        .from(versions)
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .innerJoin(latest, eq(latest.documentId, documents.id))
        .where(eq(versions.id, versionId))
        .groupBy(versions.versionNumber, versions.id, documents.id, documents.title, documents.uploaderId);
      return row ?? null;
    },

    async findMutationAuthority({ threadId }) {
      // The oldest comment's author, by a correlated subquery that does not
      // skip deleted comments.
      const [row] = await db
        .select({
          uploaderId: documents.uploaderId,
          firstAuthorId: sql`(
            SELECT ${comments.authorId} FROM ${comments}
            WHERE ${comments.threadId} = ${threads.id}
            ORDER BY ${comments.createdAt} ASC
            LIMIT 1
          )`.mapWith(decodeNullableText),
        })
        .from(threads)
        .innerJoin(versions, eq(versions.id, threads.versionId))
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .where(eq(threads.id, threadId))
        .limit(1);
      return row ?? null;
    },

    async findNotificationContext({ threadId }) {
      const [row] = await db
        .select({
          documentId: documents.id,
          documentTitle: documents.title,
          uploaderId: documents.uploaderId,
          versionId: versions.id,
          versionNumber: versions.versionNumber,
        })
        .from(threads)
        .innerJoin(versions, eq(versions.id, threads.versionId))
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .where(eq(threads.id, threadId))
        .limit(1);
      return row ?? null;
    },

    async createThread({ threadId, commentId, documentId, versionId, anchor, body, mentions, onlyIfLatest, author }) {
      return transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          if (onlyIfLatest) {
            const [current] = await tx
              .select({ id: versions.id })
              .from(versions)
              .where(eq(versions.documentId, documentId))
              .orderBy(desc(versions.versionNumber))
              .limit(1);
            if (current?.id !== versionId) return 'not_latest' as const;
          }
          await tx.insert(threads).values({ id: threadId, versionId, anchor });
          await tx.insert(comments).values({ id: commentId, threadId, authorId: author.id, body, mentions, via: author.via });
          record({ documentId, versionId, type: 'thread-created', payload: { threadId, commentId, anchor: anchor.type } });
          return 'ok' as const;
        },
      });
    },

    async resolve({ threadId, documentId, resolvedAt, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const resolved = await tx
            .update(threads)
            .set({ resolvedAt, resolvedBy: author.id, resolvedVia: author.via })
            .where(and(eq(threads.id, threadId), isNull(threads.resolvedAt)))
            .returning({ id: threads.id });
          if (resolved.length > 0) record({ documentId, type: 'thread-resolved', payload: { threadId } });
        },
      });
    },

    async reopen({ threadId, documentId, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const reopened = await tx
            .update(threads)
            .set({ resolvedAt: null, resolvedBy: null, resolvedVia: null })
            .where(and(eq(threads.id, threadId), isNotNull(threads.resolvedAt)))
            .returning({ id: threads.id });
          if (reopened.length > 0) record({ documentId, type: 'thread-reopened', payload: { threadId } });
        },
      });
    },
  };
}
