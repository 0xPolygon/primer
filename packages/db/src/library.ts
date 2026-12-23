import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { Visibility } from './documents.ts';
import type { DatabaseInternals } from './internal.ts';

import { rawRows } from './rawRows.ts';
import { comments, documentFolders, documents, folders, threads, users, versions } from './schema.ts';

/** A document in the library listings, with its uploader's display name. */
export interface LibraryDocument {
  id: string;
  title: string;
  description: string | null;
  uploaderId: string;
  visibility: Visibility;
  createdAt: Date;
  uploaderDisplayName: string;
}

/** One page of a listing, newest first, or 'invalid_cursor' when no document
 *  has the cursor's id. */
export type LibraryPage = { rows: LibraryDocument[]; hasMore: boolean } | 'invalid_cursor';

interface PageParams {
  userId: string;
  /** 'mine' keeps only the user's own uploads. */
  scope: 'all' | 'mine';
  /** The id of the last document of the previous page. */
  cursor?: string;
  limit: number;
}

/** Parses a timestamptz read as the server's text (a raw statement or a
 *  computed column) the way the timestamp columns parse it. */
const timestampText = z.string().transform((text) => new Date(text));

const count = z.number().int();

/** A row of the library page's document list. The parse is the check that the
 *  raw statement's columns still match the schema. */
const libraryListingRow = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  uploaderId: z.string(),
  uploaderDisplayName: z.string(),
  visibility: z.enum(documents.visibility.enumValues),
  ownership: z.enum(['mine', 'collaborator', 'org']),
  threadCount: count,
  activeThreadCount: count,
  lastActivityAt: timestampText,
  createdAt: timestampText,
  folderId: z.string().nullable(),
});

/** A document on the library page: how the user reaches it, its thread
 *  counts, its latest activity, and the folder the user filed it in. */
export type LibraryListing = z.output<typeof libraryListingRow>;

export interface LibraryModule {
  /** The documents in the user's library (those they uploaded, collaborate
   *  on, or that are visible to the organization and they have opened) that
   *  are not deleted, latest activity first; equal activity times come in no
   *  set order. A thread's creation and resolution, and a comment's creation,
   *  edit and deletion, are activity. */
  listDocuments(params: { userId: string }): Promise<LibraryListing[]>;
  /** The user's folders, by name ignoring case, each with how many of the
   *  documents the user filed in it are in their library and not deleted. */
  listFolders(params: { userId: string }): Promise<{ id: string; name: string; docCount: number }[]>;
  /** The user's own documents deleted less than 30 days ago by the database
   *  clock, most recently deleted first. */
  listRecentlyDeleted(params: { userId: string }): Promise<{ id: string; title: string; deletedAt: Date }[]>;
  /** The documents the user has accessed and that are not deleted: those they
   *  uploaded, collaborate on, or that are visible to the organization and
   *  they have opened. Ordered by (createdAt, id), newest first. */
  listAccessedDocuments(params: PageParams): Promise<LibraryPage>;
  /** The documents the user can read and that are not deleted, whose title or
   *  description contains `query`, case-insensitively and with LIKE
   *  wildcards matched literally. Ordered as listAccessedDocuments. */
  searchReadableDocuments(params: PageParams & { query: string }): Promise<LibraryPage>;
}

const libraryDocumentColumns = {
  id: documents.id,
  title: documents.title,
  description: documents.description,
  uploaderId: documents.uploaderId,
  visibility: documents.visibility,
  createdAt: documents.createdAt,
  uploaderDisplayName: users.displayName,
};

/**
 * Library membership, over the documents row in scope: the documents the user
 * has actually accessed, that is uploaded, collaborates on, or an org document
 * they have opened (has a document_views row). Org documents the user never
 * opened are NOT in the library; they are reachable only by direct URL ("no
 * global feed").
 */
function accessedBy(userId: string) {
  return sql`(${documents.uploaderId} = ${userId} OR EXISTS (SELECT 1 FROM document_collaborators dc WHERE dc.document_id = ${documents.id} AND dc.user_id = ${userId}) OR (${documents.visibility} = 'org' AND EXISTS (SELECT 1 FROM document_views dv WHERE dv.document_id = ${documents.id} AND dv.user_id = ${userId})))`;
}

/**
 * Keyset predicate for documents ordered by (createdAt DESC, id DESC), after
 * the document `cursor`. The cursor's created_at is read inside Postgres, not
 * round-tripped through a JS Date: a Date keeps milliseconds and the column
 * keeps microseconds, so documents created in the same millisecond as the
 * cursor would fall off the next page.
 */
function documentKeyset(cursor: string) {
  return sql`(${documents.createdAt}, ${documents.id}) < ((SELECT cursor_doc.created_at FROM documents cursor_doc WHERE cursor_doc.id = ${cursor}::uuid), ${cursor}::uuid)`;
}

export function createLibraryModule({ db }: DatabaseInternals): LibraryModule {
  /** Whether a document has the cursor's id; checked before the page is read. */
  async function cursorExists(cursor: string): Promise<boolean> {
    const [cursorRow] = await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, cursor))
      .limit(1);
    return cursorRow !== undefined;
  }

  /** Reads one more row than the page holds, to tell whether another follows. */
  function toPage(rows: LibraryDocument[], limit: number): LibraryPage {
    const hasMore = rows.length > limit;
    return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
  }

  return {
    async listDocuments({ userId }) {
      // A thread's or comment's activity is the latest of its own timestamps;
      // the two joins multiply rows per document, so the counts are DISTINCT.
      return rawRows({
        db,
        row: libraryListingRow,
        query: sql`
          WITH version_threads AS (
            SELECT ${versions.documentId}, ${threads.id} AS thread_id, ${threads.resolvedAt},
                   GREATEST(${threads.createdAt}, COALESCE(${threads.resolvedAt}, ${threads.createdAt})) AS thread_activity
              FROM ${versions}
         LEFT JOIN ${threads} ON ${threads.versionId} = ${versions.id}
          ),
          version_comments AS (
            SELECT ${versions.documentId},
                   GREATEST(${comments.createdAt}, COALESCE(${comments.updatedAt}, ${comments.createdAt}), COALESCE(${comments.deletedAt}, ${comments.createdAt})) AS comment_activity
              FROM ${versions}
         LEFT JOIN ${threads} ON ${threads.versionId} = ${versions.id}
         LEFT JOIN ${comments} ON ${comments.threadId} = ${threads.id}
          )
          SELECT
            ${documents.id},
            ${documents.title},
            ${documents.description},
            ${documents.uploaderId}    AS "uploaderId",
            ${documents.visibility},
            ${users.displayName}       AS "uploaderDisplayName",
            CASE
              WHEN ${documents.uploaderId} = ${userId} THEN 'mine'
              WHEN EXISTS (SELECT 1 FROM document_collaborators dc
                             WHERE dc.document_id = ${documents.id} AND dc.user_id = ${userId}) THEN 'collaborator'
              ELSE 'org'
            END                         AS ownership,
            COUNT(DISTINCT vt.thread_id) FILTER (WHERE vt.thread_id IS NOT NULL)::int                              AS "threadCount",
            COUNT(DISTINCT vt.thread_id) FILTER (WHERE vt.thread_id IS NOT NULL AND vt.resolved_at IS NULL)::int   AS "activeThreadCount",
            GREATEST(
              ${documents.createdAt},
              COALESCE(MAX(vt.thread_activity), ${documents.createdAt}),
              COALESCE(MAX(vc.comment_activity), ${documents.createdAt})
            )                           AS "lastActivityAt",
            ${documents.createdAt}     AS "createdAt",
            ${documentFolders.folderId} AS "folderId"
          FROM ${documents}
          INNER JOIN ${users}           ON ${users.id} = ${documents.uploaderId}
          LEFT JOIN ${documentFolders}  ON ${documentFolders.documentId} = ${documents.id} AND ${documentFolders.userId} = ${userId}
          LEFT JOIN version_threads vt  ON vt.document_id = ${documents.id}
          LEFT JOIN version_comments vc ON vc.document_id = ${documents.id}
          WHERE ${documents.deletedAt} IS NULL
            AND ${accessedBy(userId)}
          GROUP BY ${documents.id}, ${documents.title}, ${documents.description}, ${documents.uploaderId},
                   ${documents.visibility}, ${users.displayName}, ${documents.createdAt}, ${documentFolders.folderId}
          ORDER BY "lastActivityAt" DESC
        `,
      });
    },

    async listFolders({ userId }) {
      // LEFT JOIN keeps empty folders, with a count of 0.
      return db
        .select({
          id: folders.id,
          name: folders.name,
          docCount: sql`COUNT(${documentFolders.documentId}) FILTER (
            WHERE ${documentFolders.documentId} IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM ${documents}
                 WHERE ${documents.id} = ${documentFolders.documentId}
                   AND ${documents.deletedAt} IS NULL
                   AND ${accessedBy(userId)}
              )
          )::int`.mapWith((value) => count.parse(value)),
        })
        .from(folders)
        .leftJoin(
          documentFolders,
          and(eq(documentFolders.folderId, folders.id), eq(documentFolders.userId, userId)),
        )
        .where(eq(folders.userId, userId))
        .groupBy(folders.id, folders.name)
        .orderBy(sql`lower(${folders.name}) ASC`);
    },

    async listRecentlyDeleted({ userId }) {
      return db
        .select({
          id: documents.id,
          title: documents.title,
          // Never null here: the filter keeps deleted rows only.
          deletedAt: sql`${documents.deletedAt}`.mapWith((value) => timestampText.parse(value)),
        })
        .from(documents)
        .where(
          and(
            eq(documents.uploaderId, userId),
            sql`${documents.deletedAt} IS NOT NULL`,
            sql`${documents.deletedAt} > now() - interval '30 days'`,
          ),
        )
        .orderBy(desc(documents.deletedAt));
    },

    async listAccessedDocuments({ userId, scope, cursor, limit }) {
      if (cursor !== undefined && !(await cursorExists(cursor))) return 'invalid_cursor';

      const scopePredicate =
        scope === 'mine' ? sql`${documents.uploaderId} = ${userId}` : undefined;
      const keysetPredicate = cursor !== undefined ? documentKeyset(cursor) : undefined;

      const rows = await db
        .select(libraryDocumentColumns)
        .from(documents)
        .innerJoin(users, eq(users.id, documents.uploaderId))
        .where(and(sql`${documents.deletedAt} IS NULL`, accessedBy(userId), scopePredicate, keysetPredicate))
        .orderBy(desc(documents.createdAt), desc(documents.id))
        .limit(limit + 1);
      return toPage(rows, limit);
    },

    async searchReadableDocuments({ userId, query, scope, cursor, limit }) {
      if (cursor !== undefined && !(await cursorExists(cursor))) return 'invalid_cursor';

      // Escape LIKE wildcards in the user query so they are matched literally.
      const escaped = query.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const pattern = `%${escaped}%`;
      const matchPredicate = sql`(${documents.title} ILIKE ${pattern} ESCAPE '\\' OR ${documents.description} ILIKE ${pattern} ESCAPE '\\')`;
      const scopePredicate =
        scope === 'mine' ? sql`${documents.uploaderId} = ${userId}` : undefined;
      const keysetPredicate = cursor !== undefined ? documentKeyset(cursor) : undefined;
      // canRead filter: exclude private docs the caller cannot read.
      const canReadPredicate = sql`(${documents.visibility} = 'org' OR ${documents.uploaderId} = ${userId} OR EXISTS (SELECT 1 FROM document_collaborators dc WHERE dc.document_id = ${documents.id} AND dc.user_id = ${userId}))`;

      const rows = await db
        .select(libraryDocumentColumns)
        .from(documents)
        .innerJoin(users, eq(users.id, documents.uploaderId))
        .where(and(sql`${documents.deletedAt} IS NULL`, canReadPredicate, matchPredicate, scopePredicate, keysetPredicate))
        .orderBy(desc(documents.createdAt), desc(documents.id))
        .limit(limit + 1);
      return toPage(rows, limit);
    },
  };
}
