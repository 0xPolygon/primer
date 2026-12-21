import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import { v7 as uuidv7 } from 'uuid';

import type { Collaborator, CollaboratorsListResponse } from '@polygonlabs/primer-api-types';

import { AddCollaboratorRequest, UpdateCollaboratorRequest } from '@polygonlabs/primer-api-types';

import type { AppVariables, AppDeps } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import {
  canManage,
  canRead,
  effectiveRole,
  loadCollaboratorRole


} from '../lib/permissions.ts';
import { validateJsonBody } from '../lib/validate.ts';
import { logger } from '../logger.ts';

const PARSE_FAILED: Refusal = { status: 400, body: { error: 'invalid_body', message: 'JSON parse failed' } };

async function loadDocForManage(
  db: Database,
  docId: string,
  userId: string,
): Promise<
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'ok'; doc: { id: string; title: string; uploaderId: string; visibility: Visibility } }
> {
  const row = await db.documents.findById({ documentId: docId });
  if (!row) return { status: 'not_found' };
  if (row.deletedAt !== null) return { status: 'not_found' };

  const collabRole = await loadCollaboratorRole(db.collaborators, docId, userId);
  const eff = effectiveRole(
    { uploaderId: row.uploaderId, visibility: row.visibility as Visibility },
    userId,
    collabRole,
  );
  if (!canRead(row.visibility as Visibility, eff)) return { status: 'not_found' };
  if (!canManage(eff)) return { status: 'forbidden' };
  return {
    status: 'ok',
    doc: { id: row.id, title: row.title, uploaderId: row.uploaderId, visibility: row.visibility as Visibility },
  };
}

export function registerCollaboratorRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps,
): void {
  app.get('/api/documents/:docId/collaborators', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    const rows = await deps.db.collaborators.list({ documentId: docId });

    const body: CollaboratorsListResponse = {
      collaborators: rows.map((r) => ({
        userId: r.userId,
        displayName: r.displayName,
        role: r.role,
        grantedBy: r.grantedBy,
        createdAt: r.createdAt.toISOString(),
      })),
    };
    return c.json(body, 200);
  });

  app.post('/api/documents/:docId/collaborators', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    const parsed = await validateJsonBody(c, {
      schema: AddCollaboratorRequest,
      malformed: PARSE_FAILED,
      invalid: {
        status: 400,
        body: { error: 'invalid_body', message: 'userId (string) and role (commenter|responder|editor) are required' },
      },
    });
    if (!parsed.ok) return parsed.response;
    const { userId: targetUserId, role } = parsed.data;
    if (targetUserId === gate.doc.uploaderId) {
      return c.json({ error: 'owner_not_collaborator', message: 'Owner cannot be added as their own collaborator.' }, 400);
    }
    // Responder is allowed on org documents because it grants what org visibility
    // does not (event-write); commenter is not because it grants nothing there.
    if (gate.doc.visibility === 'org' && role === 'commenter') {
      return c.json(
        { error: 'invalid_role_for_visibility', message: 'Commenter role is only meaningful under private visibility.' },
        400,
      );
    }
    const target = await deps.db.users.findPerson({ userId: targetUserId });
    if (!target) return c.json({ error: 'user_not_found', message: 'target user does not exist' }, 400);

    const id = uuidv7();
    const createdAt = new Date();
    const added = await deps.db.collaborators.add({
      id,
      documentId: docId,
      userId: targetUserId,
      role,
      grantedBy: user.id,
      createdAt,
      person: target,
      author: user,
    });
    if (added === 'collaborator_exists') {
      return c.json({ error: 'collaborator_exists', message: 'that user is already a collaborator' }, 409);
    }

    void deps.notifier
      .notifyCollaboratorAdded({
        docId,
        docTitle: gate.doc.title,
        addedUserId: targetUserId,
        addedByUserId: user.id,
        role,
      })
      .catch((err) => logger.error({ err, docId, addedUserId: targetUserId }, 'notifier notifyCollaboratorAdded failed'));

    const body: Collaborator = {
      userId: targetUserId,
      displayName: target.displayName,
      role,
      grantedBy: user.id,
      createdAt: createdAt.toISOString(),
    };
    return c.json(body, 201);
  });

  app.patch('/api/documents/:docId/collaborators/:userId', async (c) => {
    const docId = c.req.param('docId');
    const targetUserId = c.req.param('userId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    const parsed = await validateJsonBody(c, {
      schema: UpdateCollaboratorRequest,
      malformed: PARSE_FAILED,
      invalid: { status: 400, body: { error: 'invalid_body', message: 'role (commenter|responder|editor) is required' } },
    });
    if (!parsed.ok) return parsed.response;
    const { role } = parsed.data;
    if (gate.doc.visibility === 'org' && role === 'commenter') {
      return c.json(
        { error: 'invalid_role_for_visibility', message: 'Commenter role is only meaningful under private visibility.' },
        400,
      );
    }

    const changed = await deps.db.collaborators.changeRole({ documentId: docId, userId: targetUserId, role, author: user });
    if (changed === 'not_found') return c.json({ error: 'not_found' }, 404);

    const row = await deps.db.collaborators.find({ documentId: docId, userId: targetUserId });
    // Found under the lock a moment ago; a row gone since is a server error, as it always was.
    if (!row) throw new Error(`collaborator ${targetUserId} on ${docId} vanished after its update`);

    const body: Collaborator = {
      userId: row.userId,
      displayName: row.displayName,
      role: row.role,
      grantedBy: row.grantedBy,
      createdAt: row.createdAt.toISOString(),
    };
    return c.json(body, 200);
  });

  app.delete('/api/documents/:docId/collaborators/:userId', async (c) => {
    const docId = c.req.param('docId');
    const targetUserId = c.req.param('userId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    await deps.db.collaborators.remove({ documentId: docId, userId: targetUserId, author: user });
    return new Response(null, { status: 204 });
  });
}
