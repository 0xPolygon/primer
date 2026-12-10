import type { ApiTokenScope, CollaboratorRole, Provenance } from '@polygonlabs/primer-api-types';

// Re-exported so existing importers (notifier, collaborators routes) keep
// one import site while the union itself lives in api-types.
export type { CollaboratorRole } from '@polygonlabs/primer-api-types';

export type Visibility = 'org' | 'private';
export type EffectiveRole = 'owner' | 'editor' | 'responder' | 'commenter' | 'stranger';

export function effectiveRole(
  doc: { uploaderId: string; visibility: Visibility },
  userId: string,
  collabRole: CollaboratorRole | null,
): EffectiveRole {
  if (doc.uploaderId === userId) return 'owner';
  if (collabRole === 'editor') return 'editor';
  if (collabRole === 'responder') return 'responder';
  if (collabRole === 'commenter') return 'commenter';
  return 'stranger';
}

export function canRead(visibility: Visibility, role: EffectiveRole): boolean {
  if (visibility === 'org') return true;
  return role !== 'stranger';
}

export function canComment(visibility: Visibility, role: EffectiveRole): boolean {
  // Same as canRead: reading implies the ability to comment.
  return canRead(visibility, role);
}

export function canEdit(role: EffectiveRole): boolean {
  // Responder is deliberately excluded: it exists so event-write can be granted without publish/rename rights.
  return role === 'owner' || role === 'editor';
}

export function canManage(role: EffectiveRole): boolean {
  return role === 'owner';
}

/**
 * Editing, deleting or restoring a comment (D8). A session acts for its
 * principal and may touch any of their comments; an authorization only the
 * comments it wrote itself.
 */
export function mayEditComment(
  user: { id: string; via: Provenance },
  comment: { authorId: string; via: Provenance | null },
): boolean {
  if (comment.authorId !== user.id) return false;
  if (user.via.kind === 'session') return true;
  return user.via.authId !== null && comment.via?.kind === user.via.kind && comment.via.authId === user.via.authId;
}

/**
 * The visibility of a new document. A session keeps the UI's default (org);
 * anything acting through an authorization creates private documents unless it
 * asks for org, which needs `documents:publish` or `documents:create_org`
 * (the latter only creates: keys that created documents before scopes were
 * bundled keep doing so without gaining the right to widen later).
 */
export function resolveCreateVisibility(
  user: { via: Provenance },
  scopes: readonly ApiTokenScope[] | null,
  requested: Visibility | undefined,
): Visibility | { missing: ApiTokenScope } {
  if (user.via.kind === 'session') return requested ?? 'org';
  if (requested !== 'org') return 'private';
  const allowed = scopes?.includes('documents:publish') || scopes?.includes('documents:create_org');
  return allowed ? 'org' : { missing: 'documents:publish' };
}

import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { documentCollaborators } from '../db/schema.ts';

export async function loadCollaboratorRole(
  docId: string,
  userId: string,
  conn: Pick<typeof db, 'select'> = db,
): Promise<CollaboratorRole | null> {
  const [row] = await conn
    .select({ role: documentCollaborators.role })
    .from(documentCollaborators)
    .where(
      and(
        eq(documentCollaborators.documentId, docId),
        eq(documentCollaborators.userId, userId),
      ),
    )
    .limit(1);
  return (row?.role as CollaboratorRole | undefined) ?? null;
}

export async function loadCollaboratorRoles(
  docIds: string[],
  userId: string,
): Promise<Map<string, CollaboratorRole>> {
  const out = new Map<string, CollaboratorRole>();
  if (docIds.length === 0) return out;
  const rows = await db
    .select({
      documentId: documentCollaborators.documentId,
      role: documentCollaborators.role,
    })
    .from(documentCollaborators)
    .where(
      and(
        eq(documentCollaborators.userId, userId),
        inArray(documentCollaborators.documentId, docIds),
      ),
    );
  for (const r of rows) out.set(r.documentId, r.role as CollaboratorRole);
  return out;
}

/** The principal's role on a document: owner of what they uploaded, otherwise
 *  their collaborator role, if any. */
export async function loadEffectiveRole(
  doc: { id: string; uploaderId: string; visibility: Visibility },
  actor: { id: string },
  conn: Pick<typeof db, 'select'> = db,
): Promise<EffectiveRole> {
  return effectiveRole(doc, actor.id, await loadCollaboratorRole(doc.id, actor.id, conn));
}
