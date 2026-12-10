import { eq } from 'drizzle-orm';
import type { ApiTokenScope } from '@polygonlabs/primer-api-types';
import type { AuthUser } from '../app.ts';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { canEdit, canRead, loadEffectiveRole, type EffectiveRole, type Visibility } from '../lib/permissions.ts';

// Lowercase only (one y/hub room per document; see routes/live.ts).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A live, undeleted document and the caller's role on it; null when there is
 *  none or the caller can't read it (both read as "not found"). */
async function loadLiveDoc(
  documentId: string,
  user: AuthUser,
): Promise<{ title: string; mode: string; role: EffectiveRole } | null> {
  if (!UUID.test(documentId)) return null;
  const [doc] = await db
    .select({
      title: documents.title,
      uploaderId: documents.uploaderId,
      visibility: documents.visibility,
      mode: documents.mode,
      deletedAt: documents.deletedAt,
    })
    .from(documents)
    .where(eq(documents.id, documentId));
  if (!doc || doc.deletedAt !== null) return null;
  const visibility = doc.visibility as Visibility;
  const role = await loadEffectiveRole({ id: documentId, uploaderId: doc.uploaderId, visibility }, user);
  if (!canRead(visibility, role)) return null;
  return { title: doc.title, mode: doc.mode, role };
}

/**
 * What a caller may do on a live document's socket: `none` (also for every
 * immutable document, which has no live copy), `read` (readers, commenters,
 * responders, and every bearer credential: agents write through the MCP
 * tools, never the socket), or `write` (owner and editors).
 */
export type LiveAccess = 'none' | 'read' | 'write';

export async function liveAccess(
  user: AuthUser,
  authMethod: 'bearer' | 'cookie' | 'mock' | undefined,
  scopes: readonly ApiTokenScope[] | null,
  documentId: string,
): Promise<LiveAccess> {
  if (scopes && !scopes.includes('documents:read')) return 'none';
  const doc = await loadLiveDoc(documentId, user);
  if (!doc || doc.mode !== 'live') return 'none';
  return authMethod !== 'bearer' && canEdit(doc.role) ? 'write' : 'read';
}

/**
 * The y/hub document permission object for `access`
 * (permissions:document:v1). Every REST route is named: a browser reaches
 * only the socket and the history routes BlockNote's version sidebar reads,
 * and never patch, rollback, prune or delete, which stay Primer's.
 * Deterministic per input, as y/hub's recheck compares answers.
 */
export function hubPermissions(access: LiveAccess, bearer = false): object | null {
  if (access === 'none') return null;
  const write = access === 'write';
  return {
    type: 'permissions:document:v1',
    ydoc: write ? '-ru-' : '-r--',
    // Every person who can read may show a cursor; a bearer credential
    // (software) only reads, its presence included.
    awareness: bearer ? '-r--' : '-ru-',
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

export type LiveFailure = { ok: false; code: 'not_found' | 'forbidden' | 'bad_request' | 'rate_limited'; message: string };
export type LiveDocAccess = { ok: true; title: string };

/**
 * The caller's access to a live document for the MCP block tools: it must
 * exist, be readable by the caller (a non-reader is told "not found"), be a
 * live document, and, when `write` is set, be editable by the caller (owner
 * or editor).
 */
export async function liveDocAccess(documentId: string, user: AuthUser, write: boolean): Promise<LiveDocAccess | LiveFailure> {
  const doc = await loadLiveDoc(documentId, user);
  if (!doc) return { ok: false, code: 'not_found', message: 'document not found' };
  if (doc.mode !== 'live') {
    return { ok: false, code: 'bad_request', message: 'this is an immutable document; block tools work on live documents only' };
  }
  if (write && !canEdit(doc.role)) {
    return { ok: false, code: 'forbidden', message: 'only the document owner or editor collaborators can edit it' };
  }
  return { ok: true, title: doc.title };
}
