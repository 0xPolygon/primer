import { and, count, eq } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { uniqueViolation } from './errors.ts';
import { documentFolders, folders } from './schema.ts';

// The unique index on (user_id, lower(name)): a user's folder names differ
// ignoring case.
const NAME_INDEX = 'folders_user_name_lower_unique';

export interface FoldersModule {
  /** Stores a new folder whose id the caller chose; 'duplicate_name' when the
   *  user already has a folder of that name, ignoring case. */
  create(params: { id: string; userId: string; name: string }): Promise<'ok' | 'duplicate_name'>;
  /** True when the folder exists and is the user's. */
  isOwnedBy(params: { folderId: string; userId: string }): Promise<boolean>;
  /** Renames the user's folder (no row when it isn't theirs);
   *  'duplicate_name' as in create. */
  rename(params: { folderId: string; userId: string; name: string; updatedAt: Date }): Promise<'ok' | 'duplicate_name'>;
  /** How many documents the user filed in the folder, deleted or not. */
  countDocuments(params: { userId: string; folderId: string }): Promise<number>;
  /** Deletes the user's folder, which unfiles its documents; false when
   *  nothing was deleted. */
  delete(params: { folderId: string; userId: string }): Promise<boolean>;
  /** Unfiles the document for the user, whether or not it was filed. */
  clearDocumentFolder(params: { userId: string; documentId: string }): Promise<void>;
  /** Files the document in the folder for the user, replacing any folder it
   *  was in. */
  setDocumentFolder(params: { userId: string; documentId: string; folderId: string }): Promise<void>;
}

function isDuplicateName(err: unknown): boolean {
  return uniqueViolation(err)?.constraint === NAME_INDEX;
}

export function createFoldersModule({ db }: DatabaseInternals): FoldersModule {
  return {
    async create({ id, userId, name }) {
      try {
        await db.insert(folders).values({ id, userId, name });
      } catch (err) {
        if (isDuplicateName(err)) return 'duplicate_name';
        throw err;
      }
      return 'ok';
    },

    async isOwnedBy({ folderId, userId }) {
      const [row] = await db
        .select({ id: folders.id })
        .from(folders)
        .where(and(eq(folders.id, folderId), eq(folders.userId, userId)));
      return !!row;
    },

    async rename({ folderId, userId, name, updatedAt }) {
      try {
        await db
          .update(folders)
          .set({ name, updatedAt })
          .where(and(eq(folders.id, folderId), eq(folders.userId, userId)));
      } catch (err) {
        if (isDuplicateName(err)) return 'duplicate_name';
        throw err;
      }
      return 'ok';
    },

    async countDocuments({ userId, folderId }) {
      const [row] = await db
        .select({ count: count() })
        .from(documentFolders)
        .where(and(eq(documentFolders.userId, userId), eq(documentFolders.folderId, folderId)));
      return row?.count ?? 0;
    },

    async delete({ folderId, userId }) {
      const result = await db
        .delete(folders)
        .where(and(eq(folders.id, folderId), eq(folders.userId, userId)))
        .returning({ id: folders.id });
      return result.length > 0;
    },

    async clearDocumentFolder({ userId, documentId }) {
      await db
        .delete(documentFolders)
        .where(and(eq(documentFolders.userId, userId), eq(documentFolders.documentId, documentId)));
    },

    async setDocumentFolder({ userId, documentId, folderId }) {
      await db
        .insert(documentFolders)
        .values({ userId, documentId, folderId })
        .onConflictDoUpdate({
          target: [documentFolders.userId, documentFolders.documentId],
          set: { folderId },
        });
    },
  };
}
