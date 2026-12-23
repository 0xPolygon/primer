import { and, desc, eq, inArray, max, sql } from 'drizzle-orm';

import type { EventAuthor } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { transactionWithRecords } from './records.ts';
import { documents, versions } from './schema.ts';

export type VersionRow = typeof versions.$inferSelect;

/** What a version listing shows of one version. */
export interface VersionSummary {
  id: string;
  versionNumber: number;
  versionNote: string | null;
  sizeBytes: number;
  createdAt: Date;
}

/** A version with what the access rules read of its document. */
export interface VersionWithDocument {
  versionId: string;
  versionNumber: number;
  documentId: string;
  storageKey: string;
  sizeBytes: number;
  uploaderId: string;
  visibility: (typeof documents.$inferSelect)['visibility'];
  documentDeletedAt: Date | null;
}

export interface VersionsModule {
  /** Every distinct versionId declared by the batch must belong to the
   *  document (issue #78 security requirement 5). Returns the ids that do
   *  NOT — a non-empty result rejects the whole batch as bad_request. */
  findForeignIds(params: { documentId: string; versionIds: string[] }): Promise<string[]>;
  /** The document's highest-numbered version; null when it has none. */
  findLatest(params: { documentId: string }): Promise<VersionRow | null>;
  /** The document's versions, highest number first. */
  listForDocument(params: { documentId: string }): Promise<VersionSummary[]>;
  /** The id of the document's version with that number; null when it has
   *  none. */
  findIdByNumber(params: { documentId: string; versionNumber: number }): Promise<string | null>;
  /** The document's highest version number; 0 when it has none. */
  maxNumber(params: { documentId: string }): Promise<number>;
  /** Stores a version whose id and number the caller chose, and records it.
   *  Any failure throws, a number another writer took included. */
  add(params: {
    versionId: string;
    documentId: string;
    versionNumber: number;
    storageKey: string;
    sizeBytes: number;
    versionNote: string | null;
    author: EventAuthor;
  }): Promise<void>;
  /** The version and its document's access fields, deleted or not; null when
   *  no version has the id. */
  findWithDocument(params: { versionId: string }): Promise<VersionWithDocument | null>;
  /** Sets the version's note and records the change, only when the note
   *  differs (NULL equal to NULL). */
  updateNote(params: {
    versionId: string;
    documentId: string;
    versionNumber: number;
    versionNote: string | null;
    author: EventAuthor;
  }): Promise<void>;
  /** One version as a listing shows it; null when no version has the id. */
  findSummary(params: { versionId: string }): Promise<VersionSummary | null>;
}

const summaryColumns = {
  id: versions.id,
  versionNumber: versions.versionNumber,
  versionNote: versions.versionNote,
  sizeBytes: versions.sizeBytes,
  createdAt: versions.createdAt,
};

export function createVersionsModule(internals: DatabaseInternals): VersionsModule {
  const { db } = internals;
  return {
    async findForeignIds({ documentId, versionIds }) {
      const distinct = [...new Set(versionIds)];
      if (distinct.length === 0) return [];
      const rows = await db
        .select({ id: versions.id })
        .from(versions)
        .where(and(eq(versions.documentId, documentId), inArray(versions.id, distinct)));
      const found = new Set(rows.map((r) => r.id));
      return distinct.filter((id) => !found.has(id));
    },

    async findLatest({ documentId }) {
      const [row] = await db
        .select()
        .from(versions)
        .where(eq(versions.documentId, documentId))
        .orderBy(desc(versions.versionNumber))
        .limit(1);
      return row ?? null;
    },

    async listForDocument({ documentId }) {
      return db
        .select(summaryColumns)
        .from(versions)
        .where(eq(versions.documentId, documentId))
        .orderBy(sql`${versions.versionNumber} DESC`);
    },

    async findIdByNumber({ documentId, versionNumber }) {
      const [row] = await db
        .select({ id: versions.id })
        .from(versions)
        .where(and(eq(versions.documentId, documentId), eq(versions.versionNumber, versionNumber)))
        .limit(1);
      return row?.id ?? null;
    },

    async maxNumber({ documentId }) {
      const [row] = await db
        .select({ maxNumber: max(versions.versionNumber) })
        .from(versions)
        .where(eq(versions.documentId, documentId));
      return row?.maxNumber ?? 0;
    },

    async add({ versionId, documentId, versionNumber, storageKey, sizeBytes, versionNote, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          await tx.insert(versions).values({
            id: versionId,
            documentId,
            versionNumber,
            storageKey,
            sizeBytes,
            versionNote,
          });
          record({ documentId, versionId, type: 'version-added', payload: { versionNumber } });
        },
      });
    },

    async findWithDocument({ versionId }) {
      const [row] = await db
        .select({
          versionId: versions.id,
          versionNumber: versions.versionNumber,
          documentId: versions.documentId,
          storageKey: versions.storageKey,
          sizeBytes: versions.sizeBytes,
          uploaderId: documents.uploaderId,
          visibility: documents.visibility,
          documentDeletedAt: documents.deletedAt,
        })
        .from(versions)
        .innerJoin(documents, eq(documents.id, versions.documentId))
        .where(eq(versions.id, versionId))
        .limit(1);
      return row ?? null;
    },

    async updateNote({ versionId, documentId, versionNumber, versionNote, author }) {
      await transactionWithRecords(internals, {
        author,
        fn: async (tx, record) => {
          const changed = await tx
            .update(versions)
            .set({ versionNote })
            .where(and(eq(versions.id, versionId), sql`${versions.versionNote} IS DISTINCT FROM ${versionNote}`))
            .returning({ id: versions.id });
          if (changed.length > 0) {
            record({ documentId, versionId, type: 'version-note-updated', payload: { versionNumber, note: versionNote } });
          }
        },
      });
    },

    async findSummary({ versionId }) {
      const [row] = await db.select(summaryColumns).from(versions).where(eq(versions.id, versionId));
      return row ?? null;
    },
  };
}
