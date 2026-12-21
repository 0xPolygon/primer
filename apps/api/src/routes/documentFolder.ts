import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import { SetDocumentFolderRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import {
  canRead,
  effectiveRole,
  loadCollaboratorRole

} from '../lib/permissions.ts';
import { validateJsonBody } from '../lib/validate.ts';

// A body that is not JSON, is not an object, or lacks a string-or-null
// folderId all get the same answer, as they did when it was checked by hand.
const INVALID_BODY: Refusal = { status: 400, body: { error: 'invalid_body' } };

async function canReadDoc(db: Database, docId: string, userId: string): Promise<boolean> {
  const doc = await db.documents.findAccessFields({ documentId: docId });
  if (!doc || doc.deletedAt !== null) return false;
  const visibility: Visibility = doc.visibility;
  const collabRole = await loadCollaboratorRole(db.collaborators, docId, userId);
  const eff = effectiveRole({ uploaderId: doc.uploaderId, visibility }, userId, collabRole);
  return canRead(visibility, eff);
}

export function registerDocumentFolderRoutes(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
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
    if (!(await canReadDoc(deps.db, docId, userId))) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (folderId === null) {
      await deps.db.folders.clearDocumentFolder({ userId, documentId: docId });
      return c.body(null, 204);
    }
    if (!(await deps.db.folders.isOwnedBy({ folderId, userId }))) {
      return c.json({ error: 'folder_forbidden' }, 403);
    }
    await deps.db.folders.setDocumentFolder({ userId, documentId: docId, folderId });
    return c.body(null, 204);
  });
}
