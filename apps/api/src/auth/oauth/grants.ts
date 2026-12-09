import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { ApiTokenScope } from '@polygonlabs/primer-api-types';
import { DEFAULT_CONSENT, expandBundles } from '@polygonlabs/primer-api-types';
import { db } from '../../db/client.ts';
import { sanitizeLabel } from '../../lib/actors.ts';
import { normalizeStoredScopes } from '../scopes.ts';
import { recheckAccess } from '../revocation.ts';

export type ResourcePath = '/' | '/mcp';

/** An OAuth grant: one per (user, client). Its client, resource and scope
 *  ceiling never change; a wider approval replaces it with a new grant. */
export interface GrantRow {
  id: string;
  userId: string;
  clientId: string;
  clientName: string;
  /** As stored; '' = show the client name. See grantLabel. */
  label: string;
  scopes: ApiTokenScope[];
  resourcePath: ResourcePath;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

interface DbGrantRow {
  id: string;
  userId: string;
  clientId: string;
  clientName: string;
  label: string;
  scopes: unknown;
  resourcePath: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  lastUsedAt: Date | string | null;
}

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));

function toGrant(r: DbGrantRow): GrantRow {
  return {
    id: r.id,
    userId: r.userId,
    clientId: r.clientId,
    clientName: r.clientName,
    label: r.label,
    scopes: normalizeStoredScopes(r.scopes, 'oauth'),
    resourcePath: r.resourcePath === '/' ? '/' : '/mcp',
    createdAt: toDate(r.createdAt),
    updatedAt: toDate(r.updatedAt),
    lastUsedAt: r.lastUsedAt === null ? null : toDate(r.lastUsedAt),
  };
}

/** The label to show: the person's name for the grant, else the client's. */
export function grantLabel(g: Pick<GrantRow, 'label' | 'clientName'>): string {
  return sanitizeLabel(g.label) || sanitizeLabel(g.clientName);
}

const SELECT_GRANT = sql`
  SELECT g.id, g.user_id AS "userId", g.client_id AS "clientId", c.client_name AS "clientName",
         g.label, g.scopes, g.resource_path AS "resourcePath", g.created_at AS "createdAt",
         g.updated_at AS "updatedAt", g.last_used_at AS "lastUsedAt"
  FROM oauth_consents g
  INNER JOIN oauth_clients c ON c.client_id = g.client_id
`;

async function findGrant(userId: string, clientId: string): Promise<GrantRow | null> {
  const rows = (await db.execute(sql`${SELECT_GRANT} WHERE g.user_id = ${userId} AND g.client_id = ${clientId} LIMIT 1`)) as unknown as DbGrantRow[];
  return rows[0] ? toGrant(rows[0]) : null;
}

/** `exec`: a transaction already holding the grant's lock reads through itself. */
export async function getGrant(id: string, exec: Pick<typeof db, 'execute'> = db): Promise<GrantRow | null> {
  const rows = (await exec.execute(sql`${SELECT_GRANT} WHERE g.id = ${id} LIMIT 1`)) as unknown as DbGrantRow[];
  return rows[0] ? toGrant(rows[0]) : null;
}

const covers = (ceiling: readonly ApiTokenScope[], wanted: readonly ApiTokenScope[]) =>
  wanted.every((s) => ceiling.includes(s));

/**
 * Records an approval. The same or a narrower ceiling on the same resource
 * keeps the grant and only updates its label; anything else revokes the old
 * grant (and every token under it) and creates a new one with a new id.
 */
export async function createGrant(input: {
  userId: string;
  clientId: string;
  label: string;
  scopes: readonly ApiTokenScope[];
  resourcePath: ResourcePath;
}): Promise<GrantRow> {
  // An empty stored list reads as a pre-grant consent (normalizeStoredScopes).
  if (input.scopes.length === 0) throw new Error('a grant needs at least one scope');
  const label = sanitizeLabel(input.label);
  const existing = await findGrant(input.userId, input.clientId);
  if (existing && existing.resourcePath === input.resourcePath && covers(existing.scopes, input.scopes)) {
    await db.execute(sql`UPDATE oauth_consents SET label = ${label}, updated_at = now() WHERE id = ${existing.id}`);
    return { ...existing, label };
  }
  if (existing) await revokeGrant(null, existing.id);
  const id = uuidv7();
  await db.execute(sql`
    INSERT INTO oauth_consents (id, user_id, client_id, scopes, label, resource_path, updated_at)
    VALUES (${id}, ${input.userId}, ${input.clientId}, ${JSON.stringify(input.scopes)}::jsonb, ${label}, ${input.resourcePath}, now())
  `);
  return (await getGrant(id))!;
}

/** The user's grant for this client when it allows `scopes` on `resourcePath`. */
export async function findCoveringGrant(
  userId: string,
  clientId: string,
  resourcePath: ResourcePath,
  scopes: readonly ApiTokenScope[],
): Promise<GrantRow | null> {
  const g = await findGrant(userId, clientId);
  return g && g.resourcePath === resourcePath && covers(g.scopes, scopes) ? g : null;
}

/**
 * The grant for a code or refresh token with no grant_id (written by an old
 * replica during a deploy). Null when the user never consented to the client:
 * the caller answers invalid_grant, never mints a grant.
 */
export async function grantForLegacy(userId: string, clientId: string): Promise<GrantRow | null> {
  return findGrant(userId, clientId);
}

export async function listGrants(userId: string): Promise<GrantRow[]> {
  const rows = (await db.execute(sql`${SELECT_GRANT} WHERE g.user_id = ${userId} ORDER BY g.created_at DESC`)) as unknown as DbGrantRow[];
  return rows.map(toGrant);
}

export async function renameGrant(userId: string, id: string, label: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    UPDATE oauth_consents SET label = ${sanitizeLabel(label)}, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id
  `)) as unknown as { id: string }[];
  return rows.length > 0;
}

/**
 * Deletes the grant, which cascades to its codes, tokens and device rows, and
 * also removes the pre-grant tokens of the same user and client. `userId` null
 * = no owner check (internal callers). Then closes its open connections.
 */
/** Deletes the grant and its pre-grant tokens inside `tx`; the caller notifies replicas after commit. */
export async function deleteGrant(tx: Pick<typeof db, 'execute'>, userId: string | null, id: string): Promise<boolean> {
  const rows = (await tx.execute(sql`
    DELETE FROM oauth_consents
    WHERE id = ${id} AND (${userId}::text IS NULL OR user_id = ${userId})
    RETURNING user_id AS "userId", client_id AS "clientId"
  `)) as unknown as { userId: string; clientId: string }[];
  const row = rows[0];
  if (!row) return false;
  for (const table of [sql`oauth_access_tokens`, sql`oauth_refresh_tokens`, sql`oauth_authorization_codes`]) {
    await tx.execute(sql`DELETE FROM ${table} WHERE grant_id IS NULL AND user_id = ${row.userId} AND client_id = ${row.clientId}`);
  }
  return true;
}

export async function revokeGrant(userId: string | null, id: string): Promise<boolean> {
  const deleted = await db.transaction((tx) => deleteGrant(tx, userId, id));
  if (deleted) await recheckAccess({ grantId: id });
  return deleted;
}

/** Notes use; throttled to one write a minute. Fire and forget. */
export function touchGrant(id: string): void {
  void db
    .execute(sql`
      UPDATE oauth_consents SET last_used_at = now()
      WHERE id = ${id} AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')
    `)
    .catch(() => undefined);
}

/** read + write + share: what a pre-grant OAuth token holds (D15). */
export const LEGACY_GRANT_SCOPES: readonly ApiTokenScope[] = expandBundles(DEFAULT_CONSENT);
