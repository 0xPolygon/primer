import type { Hono } from 'hono';
import type { z } from 'zod';

import { v7 as uuidv7 } from 'uuid';

import type {
  DocumentDetailResponse,
  DocumentDetail,
  AddVersionResponse,
  DocumentSummary,
} from '@polygonlabs/primer-api-types';

import { AddVersionForm, DocumentPatchRequest, VersionNote } from '@polygonlabs/primer-api-types';

import type { AppVariables, AppDeps } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import { hasScope, insufficientScope } from '../auth/scopes.ts';
import { canRead, canEdit, canManage, effectiveRole } from '../lib/permissions.ts';
import { validate, validateJsonBody } from '../lib/validate.ts';
import { logger } from '../logger.ts';
import { transformHtml } from '../upload/htmlPipeline.ts';
import { markdownToHtml } from '../upload/markdown.ts';
import { validateUpload } from '../upload/validate.ts';

// What a refused PATCH or new version receives. Each is the literal the route
// has always sent; a schema issue only selects which one, so the bytes never
// depend on Zod's wording.
const invalidBody = (message: string): Refusal => ({ status: 400, body: { error: 'invalid_body', message } });
const PATCH_MALFORMED = invalidBody('JSON parse failed');
const TITLE_NOT_STRING = invalidBody('title must be a string');
const TITLE_LENGTH = invalidBody('title must be 1–200 chars');
const DESCRIPTION_TOO_LONG = invalidBody('description must be ≤2000 chars');
const DESCRIPTION_NOT_STRING = invalidBody('description must be string or null');
const VISIBILITY_INVALID = invalidBody("visibility must be 'org' or 'private'");
const NO_FIELDS = invalidBody('Provide title, description, or visibility.');
const VERSION_NOTE_TOO_LONG = invalidBody('versionNote must be ≤500 chars');

// The fields are checked in this order, so the first bad field answers, as
// before. A body with none of them, or one that is not an object, has no fields.
function patchRefusal(error: z.ZodError): Refusal {
  const issueAt = (field: string) => error.issues.find((issue) => issue.path[0] === field);
  const title = issueAt('title');
  if (title) return title.code === 'invalid_type' ? TITLE_NOT_STRING : TITLE_LENGTH;
  const description = issueAt('description');
  if (description) return description.code === 'invalid_type' ? DESCRIPTION_NOT_STRING : DESCRIPTION_TOO_LONG;
  if (issueAt('visibility')) return VISIBILITY_INVALID;
  return NO_FIELDS;
}

export function registerDocumentRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps
): void {
  app.get('/api/documents/:docId', async (c) => {
    const docId = c.req.param('docId');

    const doc = await deps.db.documents.findDetailWithUploader({ documentId: docId });

    if (!doc) {
      return c.json({ error: 'not_found' }, 404);
    }

    if (doc.deletedAt !== null) {
      return c.json({ error: 'not_found' }, 404);
    }

    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: docId, userId: user.id });
    const eff = effectiveRole(doc, user.id, collabRole);
    if (!canRead(doc.visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }

    const v = await deps.db.versions.findLatest({ documentId: docId });

    if (!v) {
      return c.json({ error: 'not_found' }, 404);
    }

    const externallyShared = await deps.db.externalShares.hasActiveShare({ documentId: docId });

    const body: DocumentDetailResponse = {
      document: {
        id: doc.id,
        title: doc.title,
        description: doc.description,
        uploaderId: doc.uploaderId,
        uploaderDisplayName: doc.uploaderDisplayName,
        visibility: doc.visibility,
        createdAt: doc.createdAt.toISOString(),
        externallyShared,
      } satisfies DocumentDetail,
      latestVersion: {
        id: v.id,
        versionNumber: v.versionNumber,
        versionNote: v.versionNote,
        sizeBytes: v.sizeBytes,
        createdAt: v.createdAt.toISOString(),
      },
      myRole: eff,
    };
    try {
      await deps.db.documents.recordView({ userId: user.id, documentId: docId });
    } catch (err) {
      logger.warn({ err, docId, userId: user.id }, 'failed to upsert document_views');
    }

    return c.json(body, 200);
  });

  app.patch('/api/documents/:docId', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const parsed = await validateJsonBody(c, {
      schema: DocumentPatchRequest,
      malformed: PATCH_MALFORMED,
      invalid: patchRefusal,
    });
    if (!parsed.ok) return parsed.response;
    const updates = parsed.data;
    // A JSON body cannot carry undefined, so a field is present exactly when it is defined.
    const hasTitle = updates.title !== undefined;
    const hasDescription = updates.description !== undefined;
    const hasVisibility = updates.visibility !== undefined;
    // The route itself needs no scope: each field names its own. canManage below still applies.
    if ((hasTitle || hasDescription || updates.visibility === 'private') && !hasScope(c, 'documents:write')) {
      return insufficientScope(c, 'documents:write');
    }
    if (updates.visibility === 'org' && !hasScope(c, 'documents:publish')) {
      return insufficientScope(c, 'documents:publish');
    }

    const existing = await deps.db.documents.findAccessFields({ documentId: docId });
    if (!existing) return c.json({ error: 'not_found' }, 404);
    if (existing.deletedAt !== null) return c.json({ error: 'not_found' }, 404);

    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: docId, userId: user.id });
    const eff = effectiveRole(existing, user.id, collabRole);
    if (!canRead(existing.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }
    // Sub 1 wired this to canEdit. Sub 2: if the body includes any manage-only
    // field, require canManage instead.
    const requiresManage = hasVisibility;
    if (requiresManage) {
      if (!canManage(eff)) return c.json({ error: 'forbidden' }, 403);
    } else {
      if (!canEdit(eff)) return c.json({ error: 'forbidden' }, 403);
    }

    await deps.db.documents.updateMetadata({ documentId: docId, changes: updates, author: user });
    // A publish-only credential learns the outcome, never the document's metadata.
    if (!hasScope(c, 'documents:read') && !hasScope(c, 'documents:write')) {
      // The scope checks above let a credential without documents:write through only to change visibility.
      if (updates.visibility === undefined) throw new Error('a credential without documents:write updated a document without changing its visibility');
      return c.json({ id: docId, visibility: updates.visibility }, 200);
    }

    const updated = await deps.db.documents.findById({ documentId: docId });
    // Updated a moment ago; a row gone since is a server error, as it always was.
    if (!updated) throw new Error(`document ${docId} vanished after its update`);

    const uploaderDisplayName = await deps.db.users.findDisplayName({ userId: updated.uploaderId });

    return c.json(
      {
        id: updated.id,
        title: updated.title,
        description: updated.description,
        uploaderId: updated.uploaderId,
        uploaderDisplayName: uploaderDisplayName ?? '',
        visibility: updated.visibility,
        createdAt: updated.createdAt.toISOString(),
      },
      200
    );
  });

  app.delete('/api/documents/:docId', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const existing = await deps.db.documents.findAccessFields({ documentId: docId });
    if (!existing) return c.json({ error: 'not_found' }, 404);

    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: docId, userId: user.id });
    const eff = effectiveRole(existing, user.id, collabRole);
    if (!canRead(existing.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!canManage(eff)) return c.json({ error: 'forbidden' }, 403);

    let deletedAt = existing.deletedAt;
    if (deletedAt === null) {
      deletedAt = await deps.db.documents.softDelete({ documentId: docId, at: new Date(), author: user });
    }

    return c.json({ id: docId, deletedAt: deletedAt.toISOString() }, 200);
  });

  app.post('/api/documents/:docId/restore', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const existing = await deps.db.documents.findById({ documentId: docId });
    if (!existing) return c.json({ error: 'not_found' }, 404);

    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: docId, userId: user.id });
    const eff = effectiveRole(existing, user.id, collabRole);
    if (!canRead(existing.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!canManage(eff)) return c.json({ error: 'forbidden' }, 403);

    // Restoring brings back any unrevoked external share, so that needs
    // documents:share_external too. Checked under the row lock, so the share
    // state read is the one the restore acts on.
    const outcome = await deps.db.documents.restore({
      documentId: docId,
      title: existing.title,
      mayRestoreShared: hasScope(c, 'documents:share_external'),
      now: Date.now(),
      author: user,
    });
    if (outcome === 'expired') {
      return c.json({ error: 'restore_window_expired', message: 'Restore window has expired.' }, 409);
    }
    if (outcome === 'needs_share_external') return insufficientScope(c, 'documents:share_external');

    const uploaderDisplayName = await deps.db.users.findDisplayName({ userId: existing.uploaderId });

    return c.json(
      {
        id: existing.id,
        title: existing.title,
        description: existing.description,
        uploaderId: existing.uploaderId,
        uploaderDisplayName: uploaderDisplayName ?? '',
        visibility: existing.visibility,
        createdAt: existing.createdAt.toISOString(),
      } satisfies DocumentSummary,
      200
    );
  });

  app.get('/api/documents/:docId/versions', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const existingDoc = await deps.db.documents.findAccessFields({ documentId: docId });
    if (!existingDoc) return c.json({ error: 'not_found' }, 404);
    if (existingDoc.deletedAt !== null) return c.json({ error: 'not_found' }, 404);

    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: docId, userId: user.id });
    const eff = effectiveRole(existingDoc, user.id, collabRole);
    if (!canRead(existingDoc.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }

    const rows = await deps.db.versions.listForDocument({ documentId: docId });

    return c.json(
      {
        versions: rows.map((r) => ({
          id: r.id,
          versionNumber: r.versionNumber,
          versionNote: r.versionNote,
          sizeBytes: r.sizeBytes,
          createdAt: r.createdAt.toISOString(),
        })),
      },
      200
    );
  });

  app.post('/api/documents/:docId/versions', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const existingDoc = await deps.db.documents.findAccessFields({ documentId: docId });
    if (!existingDoc) return c.json({ error: 'not_found' }, 404);
    if (existingDoc.deletedAt !== null) return c.json({ error: 'not_found' }, 404);

    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: docId, userId: user.id });
    const eff = effectiveRole(existingDoc, user.id, collabRole);
    if (!canRead(existingDoc.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!canEdit(eff)) return c.json({ error: 'forbidden' }, 403);

    const { file, versionNote: versionNoteRaw } = AddVersionForm.parse(await c.req.parseBody());

    let bytes: Uint8Array | undefined;
    let filename = '';
    let contentType: string | undefined;
    if (file) {
      bytes = new Uint8Array(await file.arrayBuffer());
      filename = file.name;
      contentType = file.type === '' ? undefined : file.type;
    }

    const validated = validateUpload({
      file: bytes ? { filename, contentType, bytes } : undefined,
      title: 'unused-but-validator-needs-it',
      description: undefined,
    });
    if (!validated.ok) {
      return c.json({ error: validated.error, message: validated.message }, 400);
    }

    const text = new TextDecoder('utf-8').decode(validated.file.bytes);
    const lowerName = validated.file.filename.toLowerCase();
    const isMarkdown =
      lowerName.endsWith('.md') || lowerName.endsWith('.markdown');

    let preparedHtml: string;
    if (isMarkdown) {
      let mdResult;
      try {
        mdResult = markdownToHtml(text);
      } catch (err) {
        return c.json(
          {
            error: 'parse_failed',
            message: `Markdown conversion failed: ${(err as Error).message}`,
          },
          400,
        );
      }
      if (mdResult.bodyIsEmpty) {
        return c.json(
          { error: 'parse_failed', message: 'Document body is empty.' },
          400,
        );
      }
      preparedHtml = mdResult.html;
    } else {
      preparedHtml = text;
    }

    // Primer authored the HTML for Markdown uploads, so the parent app owns
    // its theme; raw HTML uploads keep their own theme handling.
    const transformed = transformHtml(preparedHtml, { themeManaged: isMarkdown });
    if (!transformed.ok) {
      return c.json({ error: transformed.error, message: transformed.message }, 400);
    }

    const note = await validate(c, {
      schema: VersionNote.optional(),
      value: versionNoteRaw,
      refusal: VERSION_NOTE_TOO_LONG,
    });
    if (!note.ok) return note.response;
    const versionNote = note.data ?? null;

    const versionId = uuidv7();
    const storageKey = `v1/${versionId}.html`;
    const transformedBytes = new TextEncoder().encode(transformed.html);

    const nextNumber = (await deps.db.versions.maxNumber({ documentId: docId })) + 1;

    await deps.storage.put(storageKey, transformedBytes);

    try {
      await deps.db.versions.add({
        versionId,
        documentId: docId,
        versionNumber: nextNumber,
        storageKey,
        sizeBytes: transformedBytes.byteLength,
        versionNote,
        author: user,
      });
    } catch (err) {
      try { await deps.storage.delete(storageKey); } catch {}
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        return c.json({ error: 'version_race', message: 'Concurrent version write; retry.' }, 409);
      }
      throw err;
    }

    const response: AddVersionResponse = {
      versionId,
      versionNumber: nextNumber,
      url: `/d/${docId}`,
    };
    return c.json(response, 201);
  });
}
