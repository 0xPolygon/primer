import { eq } from 'drizzle-orm';
import type { DocumentFormat } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { canEdit, canRead, effectiveRole, loadCollaboratorRole, type Visibility } from '../lib/permissions.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LiveFailure = { ok: false; code: 'not_found' | 'forbidden' | 'bad_request' | 'rate_limited'; message: string };
export type LiveDocAccess = { ok: true; title: string; format: DocumentFormat | null };

/**
 * The caller's access to a live document: it must exist, be readable by the
 * caller (a non-reader is told "not found"), be a live document, and, when
 * `write` is set, be editable by the caller (owner or editor).
 */
export async function liveDocAccess(
  documentId: string,
  user: { id: string },
  write: boolean,
): Promise<LiveDocAccess | LiveFailure> {
  const notFound: LiveFailure = { ok: false, code: 'not_found', message: 'document not found' };
  if (!UUID.test(documentId)) return notFound;
  const [doc] = await db
    .select({
      title: documents.title,
      uploaderId: documents.uploaderId,
      visibility: documents.visibility,
      mode: documents.mode,
      format: documents.format,
      deletedAt: documents.deletedAt,
    })
    .from(documents)
    .where(eq(documents.id, documentId));
  if (!doc || doc.deletedAt !== null) return notFound;
  const role = effectiveRole(doc, user.id, await loadCollaboratorRole(documentId, user.id));
  if (!canRead(doc.visibility as Visibility, role)) return notFound;
  if (doc.mode !== 'live') {
    return { ok: false, code: 'bad_request', message: 'this is an immutable document; block tools work on live documents only' };
  }
  if (write && !canEdit(role)) {
    return { ok: false, code: 'forbidden', message: 'only the document owner or editor collaborators can edit it' };
  }
  return { ok: true, title: doc.title, format: doc.format };
}
