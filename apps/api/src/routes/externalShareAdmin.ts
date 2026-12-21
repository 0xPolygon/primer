import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import { and, eq, isNull, sql } from 'drizzle-orm';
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

import { db } from '../db/client.ts';
import { documents, versions, externalShares, externalRecipients } from '../db/schema.ts';
import { deleteSessionsForRecipient, deleteSessionsForShare } from '../external/session.ts';
import { generateShareToken } from '../external/tokens.ts';
import { transactionWithRecord } from '../lib/events.ts';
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
  collaborators: Database['collaborators'],
  docId: string,
  userId: string,
): Promise<{ status: 'not_found' } | { status: 'forbidden' } | { status: 'ok' }> {
  const [row] = await db
    .select({
      uploaderId: documents.uploaderId,
      visibility: documents.visibility,
      deletedAt: documents.deletedAt,
    })
    .from(documents)
    .where(eq(documents.id, docId));
  if (!row || row.deletedAt !== null) return { status: 'not_found' };
  const collabRole = await loadCollaboratorRole(collaborators, docId, userId);
  const eff = effectiveRole(
    { uploaderId: row.uploaderId, visibility: row.visibility as Visibility },
    userId,
    collabRole,
  );
  if (!canRead(row.visibility as Visibility, eff)) return { status: 'not_found' };
  if (!canManage(eff)) return { status: 'forbidden' };
  return { status: 'ok' };
}

async function activeShare(docId: string): Promise<{ id: string; shareToken: string; publishedVersionId: string | null; createdAt: Date } | null> {
  const [row] = await db
    .select({
      id: externalShares.id,
      shareToken: externalShares.shareToken,
      publishedVersionId: externalShares.publishedVersionId,
      createdAt: externalShares.createdAt,
    })
    .from(externalShares)
    .where(and(eq(externalShares.documentId, docId), isNull(externalShares.revokedAt)));
  return row ?? null;
}

export function registerExternalShareAdminRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps,
): void {
  app.get('/api/documents/:docId/external-share', async (c) => {
    const docId = c.req.param('docId');
    const gate = await loadDocForManage(deps.db.collaborators, docId, c.get('user').id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    const emailEnabled = deps.notifier.emailEnabled;
    const share = await activeShare(docId);
    if (!share) {
      return c.json({ share: null, recipients: [], emailEnabled } satisfies ExternalShareResponse);
    }

    let publishedVersionNumber: number | null = null;
    if (share.publishedVersionId !== null) {
      const [v] = await db
        .select({ versionNumber: versions.versionNumber })
        .from(versions)
        .where(eq(versions.id, share.publishedVersionId));
      publishedVersionNumber = v?.versionNumber ?? null;
    }

    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const recipients = (await db.execute(sql`
      SELECT r.id, r.email,
             r.created_at      AS "createdAt",
             r.expires_at      AS "expiresAt",
             r.revoked_at      AS "revokedAt",
             r.first_viewed_at AS "firstViewedAt",
             count(v.id)::int  AS "viewCount",
             max(v.viewed_at)  AS "lastViewedAt"
      FROM external_recipients r
      LEFT JOIN external_views v ON v.recipient_id = r.id
      WHERE r.share_id = ${share.id}
      GROUP BY r.id
      ORDER BY r.created_at
    `)) as unknown as Array<{
      id: string; email: string; createdAt: Date | string; expiresAt: Date | string;
      revokedAt: Date | string | null; firstViewedAt: Date | string | null;
      viewCount: number; lastViewedAt: Date | string | null;
    }>;

    const toIso = (d: Date | string): string => (d instanceof Date ? d : new Date(d)).toISOString();
    const iso = (d: Date | string | null): string | null => (d === null ? null : toIso(d));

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
        createdAt: toIso(r.createdAt),
        expiresAt: toIso(r.expiresAt),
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
    const gate = await loadDocForManage(deps.db.collaborators, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    if (await activeShare(docId)) return c.json({ error: 'share_exists' }, 409);

    const share = {
      id: uuidv7(),
      documentId: docId,
      shareToken: generateShareToken(),
      createdBy: user.id,
    };
    await transactionWithRecord(user, async (tx, record) => {
      await tx.insert(externalShares).values(share);
      record({ documentId: docId, type: 'external-share-created', payload: { shareId: share.id } });
    });
    logger.info({ docId, shareId: share.id, userId: user.id }, 'external share created');
    return c.json({ share: { id: share.id, shareToken: share.shareToken } }, 201);
  });

  app.delete('/api/documents/:docId/external-share', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db.collaborators, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await activeShare(docId);
    if (!share) return c.json({ error: 'not_found' }, 404);

    await transactionWithRecord(user, async (tx, record) => {
      const revoked = await tx
        .update(externalShares)
        .set({ revokedAt: new Date() })
        .where(and(eq(externalShares.id, share.id), isNull(externalShares.revokedAt)))
        .returning({ id: externalShares.id });
      if (revoked.length > 0) record({ documentId: docId, type: 'external-share-revoked', payload: { shareId: share.id } });
    });
    await deleteSessionsForShare(share.id);
    logger.info({ docId, shareId: share.id }, 'external share revoked');
    return c.json({ ok: true });
  });

  app.post('/api/documents/:docId/external-share/recipients', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db.collaborators, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await activeShare(docId);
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

    const [existing] = await db
      .select({ id: externalRecipients.id, revokedAt: externalRecipients.revokedAt })
      .from(externalRecipients)
      .where(and(eq(externalRecipients.shareId, share.id), eq(externalRecipients.email, email)));
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    if (existing && existing.revokedAt === null) return c.json({ error: 'recipient_exists' }, 409);
    const id = existing?.id ?? uuidv7();
    await transactionWithRecord(user, async (tx, record) => {
      if (existing) {
        // Re-adding a previously revoked email: un-revoke with a fresh expiry.
        await tx.update(externalRecipients)
          .set({ revokedAt: null, expiresAt, addedBy: user.id })
          .where(eq(externalRecipients.id, existing.id));
      } else {
        await tx.insert(externalRecipients).values({ id, shareId: share.id, email, addedBy: user.id, expiresAt });
      }
      record({ documentId: docId, type: 'external-recipient-added', payload: { shareId: share.id, recipientId: id, email } });
    });
    return c.json({ recipient: { id, email, expiresAt: expiresAt.toISOString() } }, 201);
  });

  app.delete('/api/documents/:docId/external-share/recipients/:recipientId', async (c) => {
    const docId = c.req.param('docId');
    const recipientId = c.req.param('recipientId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db.collaborators, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await activeShare(docId);
    if (!share) return c.json({ error: 'not_found' }, 404);

    const result = await transactionWithRecord(user, async (tx, record) => {
      const revoked = await tx.update(externalRecipients)
        .set({ revokedAt: new Date() })
        .where(and(
          eq(externalRecipients.id, recipientId),
          eq(externalRecipients.shareId, share.id), // recipient must belong to THIS doc's share
          isNull(externalRecipients.revokedAt),
        ))
        .returning({ id: externalRecipients.id, email: externalRecipients.email });
      if (revoked.length > 0) {
        record({
          documentId: docId,
          type: 'external-recipient-removed',
          payload: { shareId: share.id, recipientId, email: revoked[0].email },
        });
      }
      return revoked;
    });
    if (result.length === 0) return c.json({ error: 'not_found' }, 404);
    await deleteSessionsForRecipient(recipientId);
    return c.json({ ok: true });
  });

  app.post('/api/documents/:docId/external-share/publish', async (c) => {
    const docId = c.req.param('docId');
    const user = c.get('user');
    const gate = await loadDocForManage(deps.db.collaborators, docId, user.id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await activeShare(docId);
    if (!share) return c.json({ error: 'not_found' }, 404);

    const parsed = await validateJsonBody(c, {
      schema: PublishExternalShareRequest,
      malformed: INVALID_VERSION,
      invalid: INVALID_VERSION,
    });
    if (!parsed.ok) return parsed.response;
    const { versionId } = parsed.data;
    const [version] = await db
      .select({ id: versions.id, versionNumber: versions.versionNumber })
      .from(versions)
      .where(and(eq(versions.id, versionId), eq(versions.documentId, docId)));
    if (!version) return c.json({ error: 'invalid_version' }, 400);

    await transactionWithRecord(user, async (tx, record) => {
      await tx.update(externalShares)
        .set({ publishedVersionId: version.id })
        .where(eq(externalShares.id, share.id));
      record({
        documentId: docId,
        versionId: version.id,
        type: 'external-share-published',
        payload: { shareId: share.id, versionNumber: version.versionNumber },
      });
    });
    logger.info({ docId, shareId: share.id, versionId }, 'external share published');
    return c.json({ ok: true });
  });

  app.get('/api/documents/:docId/external-share/views', async (c) => {
    const docId = c.req.param('docId');
    const gate = await loadDocForManage(deps.db.collaborators, docId, c.get('user').id);
    if (gate.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (gate.status === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    const share = await activeShare(docId);
    if (!share) return c.json({ error: 'not_found' }, 404);

    // Full audit trail for the share: revoked recipients' historical views
    // are included on purpose — revoking access must not erase history.
    // IP and user-agent stay in the DB, deliberately not exposed here.
    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const rows = (await db.execute(sql`
      SELECT v.id,
             r.email,
             ver.version_number AS "versionNumber",
             v.viewed_at        AS "viewedAt"
      FROM external_views v
      INNER JOIN external_recipients r ON r.id = v.recipient_id
      INNER JOIN versions ver          ON ver.id = v.version_id
      WHERE r.share_id = ${share.id}
      ORDER BY v.viewed_at DESC
      LIMIT ${VIEWS_LIMIT}
    `)) as unknown as Array<{
      id: string;
      email: string;
      versionNumber: number;
      viewedAt: Date | string;
    }>;
    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const [count] = (await db.execute(sql`
      SELECT count(*)::int AS total
      FROM external_views v
      INNER JOIN external_recipients r ON r.id = v.recipient_id
      WHERE r.share_id = ${share.id}
    `)) as unknown as Array<{ total: number }>;

    const body: ExternalShareViewsResponse = {
      views: rows.map((r) => ({
        id: r.id,
        email: r.email,
        versionNumber: r.versionNumber,
        viewedAt: (r.viewedAt instanceof Date ? r.viewedAt : new Date(r.viewedAt)).toISOString(),
      })),
      total: count?.total ?? 0,
    };
    return c.json(body);
  });
}
