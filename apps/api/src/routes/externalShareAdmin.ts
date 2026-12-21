import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import { v7 as uuidv7 } from 'uuid';

import type {
  ExternalShareResponse, ExternalShareViewsResponse,
} from '@polygonlabs/primer-api-types';

import {
  AddExternalRecipientRequest, PublishExternalShareRequest,
} from '@polygonlabs/primer-api-types';

import type { AppVariables, AppDeps } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import { deleteSessionsForRecipient, deleteSessionsForShare } from '../external/session.ts';
import { generateShareToken } from '../external/tokens.ts';
import {
  canManage, canRead, effectiveRole, loadCollaboratorRole
} from '../lib/permissions.ts';
import { validateJsonBody } from '../lib/validate.ts';
import { logger } from '../logger.ts';

const DEFAULT_EXPIRY_DAYS = 90;
const MAX_EXPIRY_DAYS = 365;
const VIEWS_LIMIT = 200;

// A body that is not JSON, is not an object, or has no usable field gets the
// same answer as a bad value.
const INVALID_EMAIL: Refusal = { status: 400, body: { error: 'invalid_email' } };
const INVALID_VERSION: Refusal = { status: 400, body: { error: 'invalid_version' } };

// Same manage-gate as collaborators.ts: non-readers get 404 (don't reveal the
// doc exists), readers without manage rights get 403.
async function loadDocForManage(
  db: Database,
  docId: string,
  userId: string,
): Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'ok' }> {
  const row = await db.documents.findAccessFields({ documentId: docId });
  if (!row || row.deletedAt !== null) return { status: 'not_found' };
  const collabRole = await loadCollaboratorRole(db.collaborators, docId, userId);
  const eff = effectiveRole(
    { uploaderId: row.uploaderId, visibility: row.visibility as Visibility },
    userId,
    collabRole,
  );
  if (!canRead(row.visibility as Visibility, eff)) return { status: 'not_found' };
  if (!canManage(eff)) return { status: 'forbidden' };
  return { status: 'ok' };
}

export function registerExternalShareAdminRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps,
): void {
  app.get('/api/documents/:docId/external-share', async (c) => {
    const docId = c.req.param('docId');
    const gate = await loadDocForManage(deps.db, docId, c.get('user').id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    const emailEnabled = deps.notifier.emailEnabled;
    const share = await deps.db.externalShares.findActiveByDocument({ documentId: docId });
    if (!share) {
      return c.json({ share: null, recipients: [], emailEnabled } satisfies ExternalShareResponse);
    }

    let publishedVersionNumber: number | null = null;
    if (share.publishedVersionId !== null) {
      const v = await deps.db.versions.findSummary({ versionId: share.publishedVersionId });
      publishedVersionNumber = v?.versionNumber ?? null;
    }

    const recipients = await deps.db.externalShares.listRecipientsWithViewStats({ shareId: share.id });

    const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

    const body: ExternalShareResponse = {
      emailEnabled,
      share: {
        id: share.id,
        shareToken: share.shareToken,
        publishedVersionId: share.publishedVersionId,
        publishedVersionNumber,
        createdAt: share.createdAt.toISOString(),
      },
      recipients: recipients.map((r) => ({
        id: r.id,
        email: r.email,
        createdAt: r.createdAt.toISOString(),
        expiresAt: r.expiresAt.toISOString(),
        revokedAt: iso(r.revokedAt),
        firstViewedAt: iso(r.firstViewedAt),
        viewCount: r.viewCount,
        lastViewedAt: iso(r.lastViewedAt),
      })),
    };
    return c.json(body);
  });

  app.post('/api/documents/:docId/external-share', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    if (await deps.db.externalShares.findActiveByDocument({ documentId: docId })) return c.json({ error: 'share_exists' }, 409);

    const share = {
      id: uuidv7(),
      documentId: docId,
      shareToken: generateShareToken(),
      createdBy: user.id,
    };
    await deps.db.externalShares.createShare({ ...share, author: user });
    logger.info({ docId, shareId: share.id, userId: user.id }, 'external share created');
    return c.json({ share: { id: share.id, shareToken: share.shareToken } }, 201);
  });

  app.delete('/api/documents/:docId/external-share', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await deps.db.externalShares.findActiveByDocument({ documentId: docId });
    if (!share) return c.json({ error: 'not_found' }, 404);

    await deps.db.externalShares.revokeShare({ shareId: share.id, documentId: docId, revokedAt: new Date(), author: user });
    await deleteSessionsForShare(deps.db.externalShares, share.id);
    logger.info({ docId, shareId: share.id }, 'external share revoked');
    return c.json({ ok: true });
  });

  app.post('/api/documents/:docId/external-share/recipients', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await deps.db.externalShares.findActiveByDocument({ documentId: docId });
    if (!share) return c.json({ error: 'not_found' }, 404);

    const parsed = await validateJsonBody(c, {
      schema: AddExternalRecipientRequest,
      malformed: INVALID_EMAIL,
      invalid: INVALID_EMAIL,
    });
    if (!parsed.ok) return parsed.response;
    const { email, expiresInDays } = parsed.data;
    const days = Math.min(
      expiresInDays === undefined ? DEFAULT_EXPIRY_DAYS : Math.floor(expiresInDays),
      MAX_EXPIRY_DAYS,
    );

    const existing = await deps.db.externalShares.findRecipientByEmail({ shareId: share.id, email });
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    if (existing && existing.revokedAt === null) return c.json({ error: 'recipient_exists' }, 409);
    const id = existing?.id ?? uuidv7();
    await deps.db.externalShares.addRecipient({
      recipientId: id,
      shareId: share.id,
      documentId: docId,
      email,
      addedBy: user.id,
      expiresAt,
      reinstate: existing !== null,
      author: user,
    });
    return c.json({ recipient: { id, email, expiresAt: expiresAt.toISOString() } }, 201);
  });

  app.delete('/api/documents/:docId/external-share/recipients/:recipientId', async (c) => {
    const docId = c.req.param('docId');
    const recipientId = c.req.param('recipientId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await deps.db.externalShares.findActiveByDocument({ documentId: docId });
    if (!share) return c.json({ error: 'not_found' }, 404);

    const removed = await deps.db.externalShares.removeRecipient({
      recipientId,
      shareId: share.id,
      documentId: docId,
      revokedAt: new Date(),
      author: user,
    });
    if (!removed) return c.json({ error: 'not_found' }, 404);
    await deleteSessionsForRecipient(deps.db.externalShares, recipientId);
    return c.json({ ok: true });
  });

  app.post('/api/documents/:docId/external-share/publish', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await deps.db.externalShares.findActiveByDocument({ documentId: docId });
    if (!share) return c.json({ error: 'not_found' }, 404);

    const parsed = await validateJsonBody(c, {
      schema: PublishExternalShareRequest,
      malformed: INVALID_VERSION,
      invalid: INVALID_VERSION,
    });
    if (!parsed.ok) return parsed.response;
    const { versionId } = parsed.data;
    const version = await deps.db.externalShares.findPublishableVersion({ versionId, documentId: docId });
    if (!version) return c.json({ error: 'invalid_version' }, 400);

    await deps.db.externalShares.publishVersion({
      shareId: share.id,
      documentId: docId,
      versionId: version.id,
      versionNumber: version.versionNumber,
      author: user,
    });
    logger.info({ docId, shareId: share.id, versionId }, 'external share published');
    return c.json({ ok: true });
  });

  app.get('/api/documents/:docId/external-share/views', async (c) => {
    const docId = c.req.param('docId');
    const gate = await loadDocForManage(deps.db, docId, c.get('user').id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await deps.db.externalShares.findActiveByDocument({ documentId: docId });
    if (!share) return c.json({ error: 'not_found' }, 404);

    // Full audit trail for the share: revoked recipients' historical views
    // are included on purpose — revoking access must not erase history.
    // IP and user-agent stay in the DB, deliberately not exposed here.
    const { views, total } = await deps.db.externalShares.listViews({ shareId: share.id, limit: VIEWS_LIMIT });

    const body: ExternalShareViewsResponse = {
      views: views.map((r) => ({
        id: r.id,
        email: r.email,
        versionNumber: r.versionNumber,
        viewedAt: r.viewedAt.toISOString(),
      })),
      total,
    };
    return c.json(body);
  });
}
