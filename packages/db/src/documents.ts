import { and, eq, isNull, sql } from 'drizzle-orm';

import type { PrimerEventPayloads } from '@polygonlabs/primer-api-types';

import type { EventAuthor } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { transactionWithRecords } from './records.ts';
import { documentCollaborators, documents, documentViews, externalShares, users, versions } from './schema.ts';

export type DocumentRow = typeof documents.$inferSelect;
export type Visibility = DocumentRow['visibility'];

/** A document with its uploader's display name. */
export interface DocumentWithUploader {
  id: string;
  title: string;
  description: string | null;
  uploaderId: string;
  visibility: Visibility;
  createdAt: Date;
  deletedAt: Date | null;
  uploaderDisplayName: string;
}

/** What the access rules read: the owner, the visibility, and whether the
 *  document is deleted. */
export interface DocumentAccessFields {
  uploaderId: string;
  visibility: Visibility;
  deletedAt: Date | null;
}

/** How long a deleted document can be restored. */
const RESTORE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface DocumentsModule {
  /** The document row, deleted or not; null when no row has the id. */
  findById(params: { documentId: string }): Promise<DocumentRow | null>;
  /** The document with its uploader's display name, deleted or not; null when
   *  no row has the id. */
  findDetailWithUploader(params: { documentId: string }): Promise<DocumentWithUploader | null>;
  /** The document's access fields, deleted or not; null when no row has the id. */
  findAccessFields(params: { documentId: string }): Promise<DocumentAccessFields | null>;
  /** The document's uploader and the users who collaborate on it; null when
   *  no row has the id. Two statements, as two reads. */
  findUploaderAndCollaboratorIds(params: {
    documentId: string;
  }): Promise<{ uploaderId: string; collaboratorIds: string[] } | null>;
  /** Notes that the user viewed the document now (on the database clock). */
  recordView(params: { userId: string; documentId: string }): Promise<void>;
  /** Applies the changes under the row lock and records what changed: title
   *  and description as one record, visibility as another. */
  updateMetadata(params: {
    documentId: string;
    changes: { title?: string; description?: string | null; visibility?: Visibility };
    author: EventAuthor;
  }): Promise<void>;
  /** Marks the document deleted at `at` and records it, unless it already
   *  is; returns the deletion time that stands (another writer's when it got
   *  there first). */
  softDelete(params: { documentId: string; at: Date; author: EventAuthor }): Promise<Date>;
  /**
   * Restores the deleted document under the row lock and records it, naming
   * `title`. 'expired' when it was deleted more than the restore window
   * before `now` (epoch milliseconds); 'needs_share_external' when it has an
   * unrevoked share and `mayRestoreShared` is false. Nothing is written
   * unless the answer is 'ok', and 'ok' with nothing written when there is no
   * deleted row.
   */
  restore(params: {
    documentId: string;
    title: string;
    mayRestoreShared: boolean;
    now: number;
    author: EventAuthor;
  }): Promise<'ok' | 'expired' | 'needs_share_external'>;
  /** Stores a new document and its version 1 and records the creation. */
  createWithFirstVersion(params: {
    documentId: string;
    versionId: string;
    title: string;
    description: string | null;
    uploaderId: string;
    visibility: Visibility;
    storageKey: string;
    sizeBytes: number;
    author: EventAuthor;
  }): Promise<void>;
}

export function createDocumentsModule(internals: DatabaseInternals): DocumentsModule {
  const { db } = internals;
  return {
    async findById({ documentId }) {
      const [row] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);
      return row ?? null;
    },

    async findDetailWithUploader({ documentId }) {
      const [row] = await db
        .select({
          id: documents.id,
          title: documents.title,
          description: documents.description,
          uploaderId: documents.uploaderId,
          visibility: documents.visibility,
          createdAt: documents.createdAt,
          deletedAt: documents.deletedAt,
          uploaderDisplayName: users.displayName,
        })
        .from(documents)
        .innerJoin(users, eq(users.id, documents.uploaderId))
        .where(eq(documents.id, documentId))
        .limit(1);
      return row ?? null;
    },

    async findAccessFields({ documentId }) {
      const [row] = await db
        .select({ uploaderId: documents.uploaderId, visibility: documents.visibility, deletedAt: documents.deletedAt })
        .from(documents)
        .where(eq(documents.id, documentId));
      return row ?? null;
    },

    async findUploaderAndCollaboratorIds({ documentId }) {
      const [doc] = await db
        .select({ uploaderId: documents.uploaderId })
        .from(documents)
        .where(eq(documents.id, documentId));
      if (!doc) return null;
      const rows = await db
        .select({ userId: documentCollaborators.userId })
        .from(documentCollaborators)
        .where(eq(documentCollaborators.documentId, documentId));
      return { uploaderId: doc.uploaderId, collaboratorIds: rows.map((r) => r.userId) };
    },

    async recordView({ userId, documentId }) {
      await db
        .insert(documentViews)
        .values({ userId, documentId })
        .onConflictDoUpdate({
          target: [documentViews.userId, documentViews.documentId],
          set: { viewedAt: sql`excluded.viewed_at` },
        });
    },

    async updateMetadata({ documentId, changes, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          // The values before, read under the row lock, so the record says what changed.
          const [before] = await tx
            .select({ title: documents.title, description: documents.description, visibility: documents.visibility })
            .from(documents)
            .where(eq(documents.id, documentId))
            .for('update');
          await tx.update(documents).set(changes).where(eq(documents.id, documentId));
          const changed: PrimerEventPayloads['document-updated'] = {};
          if (changes.title !== undefined && changes.title !== before.title) {
            changed.title = { from: before.title, to: changes.title };
          }
          if (changes.description !== undefined && changes.description !== before.description) {
            changed.description = { from: before.description, to: changes.description };
          }
          if (changed.title || changed.description) record({ documentId, type: 'document-updated', payload: changed });
          if (changes.visibility !== undefined && changes.visibility !== before.visibility) {
            record({
              documentId,
              type: 'visibility-changed',
              payload: { from: before.visibility, to: changes.visibility },
            });
          }
        },
      });
    },

    async softDelete({ documentId, at, author }) {
      // Only the delete that flips the row records it; a concurrent one
      // finds it already deleted and returns that time.
      return transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const [row] = await tx
            .update(documents)
            .set({ deletedAt: at })
            .where(and(eq(documents.id, documentId), isNull(documents.deletedAt)))
            .returning({ title: documents.title });
          if (row) {
            record({ documentId, type: 'document-deleted', payload: { title: row.title } });
            return at;
          }
          const [current] = await tx.select({ deletedAt: documents.deletedAt }).from(documents).where(eq(documents.id, documentId));
          return current?.deletedAt ?? at;
        },
      });
    },

    async restore({ documentId, title, mayRestoreShared, now, author }) {
      return transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const [locked] = await tx
            .select({
              deletedAt: documents.deletedAt,
              shared: sql`EXISTS(SELECT 1 FROM ${externalShares} WHERE ${externalShares.documentId} = ${documentId} AND ${externalShares.revokedAt} IS NULL)`.mapWith(
                decodeBoolean,
              ),
            })
            .from(documents)
            .where(eq(documents.id, documentId))
            .for('update');
          if (!locked || locked.deletedAt === null) return 'ok' as const;
          if (now - locked.deletedAt.getTime() > RESTORE_WINDOW_MS) return 'expired' as const;
          if (locked.shared && !mayRestoreShared) return 'needs_share_external' as const;
          await tx.update(documents).set({ deletedAt: null }).where(eq(documents.id, documentId));
          record({ documentId, type: 'document-restored', payload: { title } });
          return 'ok' as const;
        },
      });
    },

    async createWithFirstVersion({
      documentId,
      versionId,
      title,
      description,
      uploaderId,
      visibility,
      storageKey,
      sizeBytes,
      author,
    }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          await tx.insert(documents).values({
            id: documentId,
            title,
            description,
            uploaderId,
            visibility,
          });
          await tx.insert(versions).values({
            id: versionId,
            documentId,
            versionNumber: 1,
            storageKey,
            sizeBytes,
            versionNote: null,
          });
          record({ documentId, versionId, type: 'document-created', payload: { title, visibility } });
        },
      });
    },
  };
}

/** Decodes the boolean the driver returns for an EXISTS column. */
function decodeBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`expected a boolean column value, got ${typeof value}`);
  }
  return value;
}
