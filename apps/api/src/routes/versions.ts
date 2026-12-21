import type { Hono } from 'hono';
import type { z } from 'zod';

import type { VersionSummaryDTO } from '@polygonlabs/primer-api-types';

import { VersionPatchRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import {
  canRead, canEdit, effectiveRole, loadCollaboratorRole

} from '../lib/permissions.ts';
import { validateJsonBody } from '../lib/validate.ts';

// What a refused note edit receives: the literals the route has always sent.
// A schema issue only selects which one.
const invalidBody = (message: string): Refusal => ({ status: 400, body: { error: 'invalid_body', message } });
const MALFORMED = invalidBody('JSON parse failed');
const NOTE_REQUIRED = invalidBody('versionNote required (string or null)');
const NOTE_TOO_LONG = invalidBody('versionNote must be ≤500 chars');
const NOTE_NOT_STRING = invalidBody('versionNote must be string or null');

// A body that is not an object has no versionNote, so it is answered as missing.
function noteRefusal(error: z.ZodError): Refusal {
  const issue = error.issues.find((i) => i.path[0] === 'versionNote');
  if (!issue || issue.code === 'custom') return NOTE_REQUIRED;
  return issue.code === 'invalid_type' ? NOTE_NOT_STRING : NOTE_TOO_LONG;
}

export function registerVersionRoutes(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.patch('/api/versions/:versionId', async (c) => {
    const versionId = c.req.param('versionId');
    const user = c.get('user');

    const parsed = await validateJsonBody(c, { schema: VersionPatchRequest, malformed: MALFORMED, invalid: noteRefusal });
    if (!parsed.ok) return parsed.response;
    const { versionNote } = parsed.data;

    const row = await deps.db.versions.findWithDocument({ versionId });
    if (!row) return c.json({ error: 'not_found' }, 404);
    if (row.documentDeletedAt !== null) return c.json({ error: 'not_found' }, 404);

    const collabRole = await loadCollaboratorRole(deps.db.collaborators, row.documentId, user.id);
    const eff = effectiveRole(
      { uploaderId: row.uploaderId, visibility: row.visibility as Visibility },
      user.id,
      collabRole,
    );
    if (!canRead(row.visibility as Visibility, eff)) return c.json({ error: 'not_found' }, 404);
    if (!canEdit(eff)) return c.json({ error: 'forbidden' }, 403);

    await deps.db.versions.updateNote({
      versionId,
      documentId: row.documentId,
      versionNumber: row.versionNumber,
      versionNote,
      author: user,
    });

    const updated = await deps.db.versions.findSummary({ versionId });
    // Updated a moment ago; a row gone since is a server error, as it always was.
    if (!updated) throw new Error(`version ${versionId} vanished after its update`);

    const dto: VersionSummaryDTO = {
      id: updated.id,
      versionNumber: updated.versionNumber,
      versionNote: updated.versionNote,
      sizeBytes: updated.sizeBytes,
      createdAt: updated.createdAt.toISOString(),
    };
    return c.json(dto, 200);
  });
}
