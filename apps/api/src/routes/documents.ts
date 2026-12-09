import type { Hono } from 'hono';
import { eq, desc, sql } from 'drizzle-orm';
import type { AppVariables, AppDeps } from '../app.ts';
import type {
  DocumentDetailResponse,
  DocumentDetail,
  AddVersionResponse,
  DocumentSummary,
  PrimerEventPayloads,
} from '@polygonlabs/primer-api-types';
import { documents, versions, users } from '../db/schema.ts';
import { db } from '../db/client.ts';
import { logger } from '../logger.ts';
import { validateUpload } from '../upload/validate.ts';
import {
  canRead, canEdit, canManage, loadEffectiveRole,
  type Visibility,
} from '../lib/permissions.ts';
import { publishDocument } from '../lib/publish.ts';
import { recheckAccess } from '../auth/revocation.ts';
import { refusalResponse } from './upload.ts';
import { hasScope, insufficientScope } from '../auth/scopes.ts';
import { transactionWithRecord } from '../lib/events.ts';

export function registerDocumentRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps
): void {
  app.get('/api/documents/:docId', async (c) => {
    const docId = c.req.param('docId');

    const docRows = await db
      .select({
        id: documents.id,
        title: documents.title,
        description: documents.description,
        uploaderId: documents.uploaderId,
        visibility: documents.visibility,
        mode: documents.mode,
        format: documents.format,
        createdAt: documents.createdAt,
        deletedAt: documents.deletedAt,
        uploaderDisplayName: users.displayName,
      })
      .from(documents)
      .innerJoin(users, eq(users.id, documents.uploaderId))
      .where(eq(documents.id, docId))
      .limit(1);

    if (docRows.length === 0) {
      return c.json({ error: 'not_found' }, 404);
    }

    if (docRows[0].deletedAt !== null) {
      return c.json({ error: 'not_found' }, 404);
    }

    const user = c.get('user');
    const eff = await loadEffectiveRole({ id: docId, uploaderId: docRows[0].uploaderId, visibility: docRows[0].visibility as Visibility }, user);
    if (!canRead(docRows[0].visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }

    const versionRows = await db
      .select()
      .from(versions)
      .where(eq(versions.documentId, docId))
      .orderBy(desc(versions.versionNumber))
      .limit(1);

    if (versionRows.length === 0) {
      return c.json({ error: 'not_found' }, 404);
    }

    const doc = docRows[0];
    const v = versionRows[0];

    const [ext] = (await db.execute(sql`
      SELECT EXISTS(
        SELECT 1 FROM external_shares
        WHERE document_id = ${docId} AND revoked_at IS NULL
      ) AS "externallyShared"
    `)) as unknown as Array<{ externallyShared: boolean }>;

    const body: DocumentDetailResponse = {
      document: {
        id: doc.id,
        title: doc.title,
        description: doc.description,
        uploaderId: doc.uploaderId,
        uploaderDisplayName: doc.uploaderDisplayName,
        visibility: doc.visibility as 'org' | 'private',
        mode: doc.mode,
        format: doc.format,
        createdAt: doc.createdAt.toISOString(),
        externallyShared: Boolean(ext?.externallyShared),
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
      await db.execute(sql`
        INSERT INTO document_views (user_id, document_id)
        VALUES (${user.id}, ${docId})
        ON CONFLICT (user_id, document_id) DO UPDATE SET viewed_at = excluded.viewed_at
      `);
    } catch (err) {
      logger.warn({ err, docId, userId: user.id }, 'failed to upsert document_views');
    }

    return c.json(body, 200);
  });

  app.patch('/api/documents/:docId', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    let payload: { title?: unknown; description?: unknown; visibility?: unknown };
    try {
      payload = (await c.req.json()) as { title?: unknown; description?: unknown; visibility?: unknown };
    } catch {
      return c.json({ error: 'invalid_body', message: 'JSON parse failed' }, 400);
    }

    const hasTitle = Object.prototype.hasOwnProperty.call(payload, 'title');
    const hasDescription = Object.prototype.hasOwnProperty.call(payload, 'description');

    const updates: { title?: string; description?: string | null; visibility?: 'org' | 'private' } = {};

    if (hasTitle) {
      if (typeof payload.title !== 'string') {
        return c.json({ error: 'invalid_body', message: 'title must be a string' }, 400);
      }
      const trimmed = payload.title.trim();
      if (trimmed.length === 0 || trimmed.length > 200) {
        return c.json({ error: 'invalid_body', message: 'title must be 1–200 chars' }, 400);
      }
      updates.title = trimmed;
    }

    if (hasDescription) {
      if (payload.description === null) {
        updates.description = null;
      } else if (typeof payload.description === 'string') {
        const trimmed = payload.description.trim();
        if (trimmed.length > 2000) {
          return c.json({ error: 'invalid_body', message: 'description must be ≤2000 chars' }, 400);
        }
        updates.description = trimmed.length === 0 ? null : trimmed;
      } else {
        return c.json({ error: 'invalid_body', message: 'description must be string or null' }, 400);
      }
    }

    const hasVisibility = Object.prototype.hasOwnProperty.call(payload, 'visibility');
    if (hasVisibility) {
      if (payload.visibility !== 'org' && payload.visibility !== 'private') {
        return c.json(
          { error: 'invalid_body', message: "visibility must be 'org' or 'private'" },
          400,
        );
      }
      updates.visibility = payload.visibility;
    }

    if (!hasTitle && !hasDescription && !hasVisibility) {
      return c.json({ error: 'invalid_body', message: 'Provide title, description, or visibility.' }, 400);
    }
    // The route itself needs no scope: each field names its own. canManage below still applies.
    if ((hasTitle || hasDescription || updates.visibility === 'private') && !hasScope(c, 'documents:write')) {
      return insufficientScope(c, 'documents:write');
    }
    if (updates.visibility === 'org' && !hasScope(c, 'documents:publish')) {
      return insufficientScope(c, 'documents:publish');
    }

    const [existing] = await db
      .select({ uploaderId: documents.uploaderId, visibility: documents.visibility, deletedAt: documents.deletedAt })
      .from(documents)
      .where(eq(documents.id, docId));
    if (!existing) return c.json({ error: 'not_found' }, 404);
    if (existing.deletedAt !== null) return c.json({ error: 'not_found' }, 404);

    const eff = await loadEffectiveRole({ id: docId, uploaderId: existing.uploaderId, visibility: existing.visibility as Visibility }, user);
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

    await transactionWithRecord(user, async (tx, record) => {
      // The values before, read under the row lock, so the record says what changed.
      // NO KEY UPDATE: an event writer holding the event-ordering lock takes
      // KEY SHARE on this row (its foreign key), which FOR UPDATE would block.
      const [before] = await tx
        .select({ title: documents.title, description: documents.description, visibility: documents.visibility })
        .from(documents)
        .where(eq(documents.id, docId))
        .for('no key update');
      await tx.update(documents).set(updates).where(eq(documents.id, docId));
      const changed: PrimerEventPayloads['document-updated'] = {};
      if (updates.title !== undefined && updates.title !== before.title) {
        changed.title = { from: before.title, to: updates.title };
      }
      if (updates.description !== undefined && updates.description !== before.description) {
        changed.description = { from: before.description, to: updates.description };
      }
      if (changed.title || changed.description) record({ documentId: docId, type: 'document-updated', payload: changed });
      if (updates.visibility !== undefined && updates.visibility !== before.visibility) {
        record({
          documentId: docId,
          type: 'visibility-changed',
          payload: { from: before.visibility as Visibility, to: updates.visibility },
        });
      }
    });
    if (updates.visibility !== undefined) await recheckAccess({ documentId: docId });
    // A publish-only credential learns the outcome, never the document's metadata.
    if (!hasScope(c, 'documents:read') && !hasScope(c, 'documents:write')) {
      return c.json({ id: docId, visibility: updates.visibility! }, 200);
    }

    const [updated] = await db
      .select({
        id: documents.id,
        title: documents.title,
        description: documents.description,
        uploaderId: documents.uploaderId,
        visibility: documents.visibility,
        mode: documents.mode,
        format: documents.format,
        createdAt: documents.createdAt,
      })
      .from(documents)
      .where(eq(documents.id, docId));

    const [uploader] = await db
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, updated.uploaderId));

    return c.json(
      {
        id: updated.id,
        title: updated.title,
        description: updated.description,
        uploaderId: updated.uploaderId,
        uploaderDisplayName: uploader?.displayName ?? '',
        visibility: updated.visibility as 'org' | 'private',
        mode: updated.mode,
        format: updated.format,
        createdAt: updated.createdAt.toISOString(),
      },
      200
    );
  });

  app.delete('/api/documents/:docId', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const [existing] = await db
      .select({ uploaderId: documents.uploaderId, visibility: documents.visibility, deletedAt: documents.deletedAt })
      .from(documents)
      .where(eq(documents.id, docId));
    if (!existing) return c.json({ error: 'not_found' }, 404);

    const eff = await loadEffectiveRole({ id: docId, uploaderId: existing.uploaderId, visibility: existing.visibility as Visibility }, user);
    if (!canRead(existing.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!canManage(eff)) return c.json({ error: 'forbidden' }, 403);

    let deletedAt: Date;
    if (existing.deletedAt !== null) {
      deletedAt = existing.deletedAt;
    } else {
      deletedAt = new Date();
      await transactionWithRecord(user, async (tx, record) => {
        const [row] = await tx
          .update(documents)
          .set({ deletedAt })
          .where(eq(documents.id, docId))
          .returning({ title: documents.title });
        record({ documentId: docId, type: 'document-deleted', payload: { title: row.title } });
      });
      await recheckAccess({ documentId: docId });
    }

    return c.json({ id: docId, deletedAt: deletedAt.toISOString() }, 200);
  });

  app.post('/api/documents/:docId/restore', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const [existing] = await db
      .select({
        id: documents.id,
        title: documents.title,
        description: documents.description,
        uploaderId: documents.uploaderId,
        visibility: documents.visibility,
        mode: documents.mode,
        format: documents.format,
        createdAt: documents.createdAt,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(eq(documents.id, docId));
    if (!existing) return c.json({ error: 'not_found' }, 404);

    const eff = await loadEffectiveRole({ id: docId, uploaderId: existing.uploaderId, visibility: existing.visibility as Visibility }, user);
    if (!canRead(existing.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (!canManage(eff)) return c.json({ error: 'forbidden' }, 403);

    // Restoring brings back any unrevoked external share, so that needs
    // documents:share_external too. Checked under the row lock, so the share
    // state read is the one the restore acts on.
    const outcome = await transactionWithRecord(user, async (tx, record) => {
      const [locked] = (await tx.execute(sql`
        SELECT deleted_at AS "deletedAt",
               EXISTS(SELECT 1 FROM external_shares WHERE document_id = ${docId} AND revoked_at IS NULL) AS "shared"
        FROM documents WHERE id = ${docId} FOR NO KEY UPDATE
      `)) as unknown as { deletedAt: Date | string | null; shared: boolean }[];
      if (!locked || locked.deletedAt === null) return 'ok' as const;
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      if (Date.now() - new Date(locked.deletedAt).getTime() > THIRTY_DAYS_MS) return 'expired' as const;
      if (locked.shared && !hasScope(c, 'documents:share_external')) return 'needs_share_external' as const;
      await tx.update(documents).set({ deletedAt: null }).where(eq(documents.id, docId));
      record({ documentId: docId, type: 'document-restored', payload: { title: existing.title } });
      return 'ok' as const;
    });
    if (outcome === 'expired') {
      return c.json({ error: 'restore_window_expired', message: 'Restore window has expired.' }, 409);
    }
    if (outcome === 'needs_share_external') return insufficientScope(c, 'documents:share_external');

    const [uploader] = await db
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, existing.uploaderId));

    return c.json(
      {
        id: existing.id,
        title: existing.title,
        description: existing.description,
        uploaderId: existing.uploaderId,
        uploaderDisplayName: uploader?.displayName ?? '',
        visibility: existing.visibility as 'org' | 'private',
        mode: existing.mode,
        format: existing.format,
        createdAt: existing.createdAt.toISOString(),
      } satisfies DocumentSummary,
      200
    );
  });

  app.get('/api/documents/:docId/versions', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');

    const [existingDoc] = await db
      .select({ uploaderId: documents.uploaderId, visibility: documents.visibility, deletedAt: documents.deletedAt })
      .from(documents)
      .where(eq(documents.id, docId));
    if (!existingDoc) return c.json({ error: 'not_found' }, 404);
    if (existingDoc.deletedAt !== null) return c.json({ error: 'not_found' }, 404);

    const eff = await loadEffectiveRole({ id: docId, uploaderId: existingDoc.uploaderId, visibility: existingDoc.visibility as Visibility }, user);
    if (!canRead(existingDoc.visibility as Visibility, eff)) {
      return c.json({ error: 'not_found' }, 404);
    }

    const rows = await db
      .select({
        id: versions.id,
        versionNumber: versions.versionNumber,
        versionNote: versions.versionNote,
        sizeBytes: versions.sizeBytes,
        createdAt: versions.createdAt,
      })
      .from(versions)
      .where(eq(versions.documentId, docId))
      .orderBy(sql`${versions.versionNumber} DESC`);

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

    const form = await c.req.parseBody();
    const file = form['file'];
    const versionNoteRaw = form['versionNote'];
    const baseRaw = form['baseVersionNumber'];

    let baseVersionNumber: number | undefined;
    if (typeof baseRaw === 'string' && baseRaw.trim().length > 0) {
      baseVersionNumber = Number(baseRaw);
      if (!Number.isInteger(baseVersionNumber) || baseVersionNumber < 1) {
        return c.json({ error: 'invalid_body', message: 'baseVersionNumber must be a positive integer' }, 400);
      }
    }

    let bytes: Uint8Array | undefined;
    let filename = '';
    let contentType: string | undefined;
    if (file instanceof File) {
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

    const result = await publishDocument(deps.storage, {
      actor: c.get('user'),
      documentId: docId,
      content: validated.file.bytes,
      filename: validated.file.filename,
      format: validated.format,
      versionNote: typeof versionNoteRaw === 'string' ? versionNoteRaw : null,
      baseVersionNumber,
    });
    if (!result.ok) return refusalResponse(c, result);

    const response: AddVersionResponse = {
      versionId: result.versionId,
      versionNumber: result.versionNumber,
      url: `/d/${docId}`,
    };
    return c.json(response, 201);
  });
}
