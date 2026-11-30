import { and, eq, isNull } from 'drizzle-orm';
import type { ApiTokenScope } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { canEdit, canRead, effectiveRole, loadCollaboratorRole, type Visibility } from '../lib/permissions.ts';

/**
 * What a caller may do on a live document: `none`, `read` (readers,
 * commenters, responders, and every bearer credential: agents write through
 * the MCP tools, never the socket), or `write` (owner and editors).
 */
export type LiveAccess = 'none' | 'read' | 'write';

export async function liveAccess(
  user: { id: string },
  authMethod: 'bearer' | 'cookie' | 'mock' | undefined,
  scopes: readonly ApiTokenScope[] | null,
  documentId: string,
): Promise<LiveAccess> {
  if (scopes && !scopes.includes('documents:read')) return 'none';
  const [doc] = await db
    .select({ uploaderId: documents.uploaderId, visibility: documents.visibility })
    .from(documents)
    .where(and(eq(documents.id, documentId), isNull(documents.deletedAt)))
    .limit(1);
  if (!doc) return 'none';
  const role = effectiveRole(
    { uploaderId: doc.uploaderId, visibility: doc.visibility as Visibility },
    user.id,
    await loadCollaboratorRole(documentId, user.id),
  );
  if (!canRead(doc.visibility as Visibility, role)) return 'none';
  return authMethod !== 'bearer' && canEdit(role) ? 'write' : 'read';
}

/**
 * The y/hub document permission object for `access`
 * (permissions:document:v1). Every REST route is named: a browser reaches
 * only the socket and the history routes BlockNote's version sidebar reads,
 * and never patch, rollback, prune or delete, which stay Primer's.
 * Deterministic per input, as y/hub's recheck compares answers.
 */
export function hubPermissions(access: LiveAccess): object | null {
  if (access === 'none') return null;
  const write = access === 'write';
  return {
    type: 'permissions:document:v1',
    ydoc: write ? '-ru-' : '-r--',
    // Everyone who can read may show a cursor.
    awareness: '-ru-',
    // Named versions are metadata: editors name and rename them.
    history: { from: 0, version: write ? 'crud' : '-r--' },
    endpoint: {
      ws: write ? '-ru-' : '-r--',
      ydoc: '-r--',
      version: write ? 'crud' : '-r--',
      activity: '-r--',
      changeset: '-r--',
    },
  };
}
