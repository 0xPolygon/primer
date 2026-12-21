import type { Hono } from 'hono';

import { and, eq } from 'drizzle-orm';

import { SetDocumentFolderRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import { db } from '../db/client.ts';
import { documents, folders, documentFolders } from '../db/schema.ts';
import {
  canRead,
  effectiveRole,
  loadCollaboratorRole

} from '../lib/permissions.ts';
import { validateJsonBody } from '../lib/validate.ts';

// A body that is not JSON, is not an object, or lacks a string-or-null
// folderId all get the same answer, as they did when it was checked by hand.
const INVALID_BODY: Refusal = { status: 400, body: { error: 'invalid_body' } };

async function canReadDoc(docId: string, userId: string): Promise<boolean> {
  const [doc] = await db
    .select({
      uploaderId: documents.uploaderId,
      visibility: documents.visibility,
      deletedAt: documents.deletedAt,
    })
    .from(documents)
    .where(eq(documents.id, docId));
  if (!doc || doc.deletedAt !== null) return false;
  const visibility = doc.visibility as Visibility;
  const collabRole = await loadCollaboratorRole(docId, userId);
  const eff = effectiveRole({ uploaderId: doc.uploaderId, visibility }, userId, collabRole);
  return canRead(visibility, eff);
}

async function folderBelongsTo(folderId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.userId, userId)));
  return !!row;
}

export function registerDocumentFolderRoutes(app: Hono<{ Variables: AppVariables }>, _deps: AppDeps): void {
  app.put('/api/documents/:docId/folder', async (c) => {
    const userId = c.get('user').id;
    const docId = c.req.param('docId');
    const parsed = await validateJsonBody(c, {
      schema: SetDocumentFolderRequest,
      malformed: INVALID_BODY,
      invalid: INVALID_BODY,
    });
    if (!parsed.ok) return parsed.response;
    const { folderId } = parsed.data;
    if (!(await canReadDoc(docId, userId))) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (folderId === null) {
      await db
        .delete(documentFolders)
        .where(and(eq(documentFolders.userId, userId), eq(documentFolders.documentId, docId)));
      return c.body(null, 204);
    }
    if (!(await folderBelongsTo(folderId, userId))) {
      return c.json({ error: 'folder_forbidden' }, 403);
    }
    await db
      .insert(documentFolders)
      .values({ userId, documentId: docId, folderId })
      .onConflictDoUpdate({
        target: [documentFolders.userId, documentFolders.documentId],
        set: { folderId },
      });
    return c.body(null, 204);
  });
}
