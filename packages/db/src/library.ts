import { and, desc, eq, sql } from 'drizzle-orm';

import type { Visibility } from './documents.ts';
import type { DatabaseInternals } from './internal.ts';

import { documents, users } from './schema.ts';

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

export interface LibraryModule {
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
    async listAccessedDocuments({ userId, scope, cursor, limit }) {
      if (cursor !== undefined && !(await cursorExists(cursor))) return 'invalid_cursor';

      const scopePredicate =
        scope === 'mine' ? sql`${documents.uploaderId} = ${userId}` : undefined;
      const keysetPredicate = cursor !== undefined ? documentKeyset(cursor) : undefined;
      // Library scope: docs the caller has accessed — created, collaborates on,
      // or an org doc they've opened (has a document_views row). Org docs the
      // caller never opened are excluded, mirroring the dashboard library.
      const accessedPredicate = sql`(${documents.uploaderId} = ${userId} OR EXISTS (SELECT 1 FROM document_collaborators dc WHERE dc.document_id = ${documents.id} AND dc.user_id = ${userId}) OR (${documents.visibility} = 'org' AND EXISTS (SELECT 1 FROM document_views dv WHERE dv.document_id = ${documents.id} AND dv.user_id = ${userId})))`;

      const rows = await db
        .select(libraryDocumentColumns)
        .from(documents)
        .innerJoin(users, eq(users.id, documents.uploaderId))
        .where(and(sql`${documents.deletedAt} IS NULL`, accessedPredicate, scopePredicate, keysetPredicate))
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
