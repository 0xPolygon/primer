import type { Hono } from 'hono';

import type { LibraryResponse, LibraryDocument, FolderDTO, DeletedDocumentEntry } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';

export function registerLibraryRoute(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.get('/api/library', async (c) => {
    const userId = c.get('user').id;

    // Docs in the caller's library: own OR collaborator OR org-doc-they've-opened.
    const docRows = await deps.db.library.listDocuments({ userId });
    const folderRows = await deps.db.library.listFolders({ userId });
    const deletedRows = await deps.db.library.listRecentlyDeleted({ userId });

    const documentsOut: LibraryDocument[] = docRows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      uploaderId: r.uploaderId,
      uploaderDisplayName: r.uploaderDisplayName,
      visibility: r.visibility,
      ownership: r.ownership,
      threadCount: r.threadCount,
      activeThreadCount: r.activeThreadCount,
      lastActivityAt: r.lastActivityAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      folderId: r.folderId,
    }));

    const foldersOut: FolderDTO[] = folderRows.map((r) => ({
      id: r.id,
      name: r.name,
      docCount: r.docCount,
    }));

    const recentlyDeleted: DeletedDocumentEntry[] = deletedRows.map((r) => {
      const deletedDate = r.deletedAt;
      const ageDays = (Date.now() - deletedDate.getTime()) / (24 * 60 * 60 * 1000);
      const daysRemaining = Math.max(0, Math.min(30, Math.ceil(30 - ageDays)));
      return {
        id: r.id,
        title: r.title,
        deletedAt: deletedDate.toISOString(),
        daysRemaining,
      };
    });

    const body: LibraryResponse = { folders: foldersOut, documents: documentsOut, recentlyDeleted };
    return c.json(body, 200);
  });
}
