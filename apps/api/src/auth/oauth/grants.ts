import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import { db } from '../../db/client.ts';
import { sanitizeLabel } from '../../lib/actors.ts';
import { recheckAccess } from '../revocation.ts';
import { parseStoredScopes } from '../scopes.ts';

export type ResourcePath = '/' | '/mcp';

/** An OAuth grant: one per (user, client). Its client and resource never
 *  change. Approving a different scope set replaces it with a new grant;
 *  settings may narrow it in place (narrowGrant). */
export interface GrantRow {
  id: string;
  userId: string;
  clientId: string;
  clientName: string;
  clientRedirectUris: string[];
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
  clientRedirectUris: string[];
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
    clientRedirectUris: r.clientRedirectUris,
    label: r.label,
    scopes: parseStoredScopes(r.scopes),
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
         c.redirect_uris AS "clientRedirectUris",
         g.label, g.scopes, g.resource_path AS "resourcePath", g.created_at AS "createdAt",
         g.updated_at AS "updatedAt", g.last_used_at AS "lastUsedAt"
  FROM oauth_consents g
  INNER JOIN oauth_clients c ON c.client_id = g.client_id
`;

async function findGrant(userId: string, clientId: string): Promise<GrantRow | null> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`${SELECT_GRANT} WHERE g.user_id = ${userId} AND g.client_id = ${clientId} LIMIT 1`)) as unknown as DbGrantRow[];
  return rows[0] ? toGrant(rows[0]) : null;
}

/** `exec`: a transaction already holding the grant's lock reads through itself. */
export async function getGrant(id: string, exec: Pick<typeof db, 'execute'> = db): Promise<GrantRow | null> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await exec.execute(sql`${SELECT_GRANT} WHERE g.id = ${id} LIMIT 1`)) as unknown as DbGrantRow[];
  return rows[0] ? toGrant(rows[0]) : null;
}

const covers = (ceiling: readonly ApiTokenScope[], wanted: readonly ApiTokenScope[]) =>
  wanted.every((s) => ceiling.includes(s));

const sameSet = (a: readonly ApiTokenScope[], b: readonly ApiTokenScope[]) => covers(a, b) && covers(b, a);

/**
 * Records an approval. Exactly the same scopes on the same resource keep the
 * grant and only update its label; anything else revokes the old grant (and
 * every token under it) and creates a new one with a new id.
 */
export async function createGrant(input: {
  userId: string;
  clientId: string;
  label: string;
  scopes: readonly ApiTokenScope[];
  resourcePath: ResourcePath;
}): Promise<GrantRow> {
  if (input.scopes.length === 0) throw new Error('a grant needs at least one scope');
  const label = sanitizeLabel(input.label);
  const existing = await findGrant(input.userId, input.clientId);
  if (existing && existing.resourcePath === input.resourcePath && sameSet(existing.scopes, input.scopes)) {
    await db.execute(sql`UPDATE oauth_consents SET label = ${label}, updated_at = now() WHERE id = ${existing.id}`);
    return { ...existing, label };
  }
  if (existing) await revokeGrant(null, existing.id);
  const id = uuidv7();
  await db.execute(sql`
    INSERT INTO oauth_consents (id, user_id, client_id, scopes, label, resource_path, updated_at)
    VALUES (${id}, ${input.userId}, ${input.clientId}, ${JSON.stringify(input.scopes)}::jsonb, ${label}, ${input.resourcePath}, now())
  `);
  const created = await getGrant(id);
  if (!created) throw new Error(`grant ${id} was not found after it was inserted`);
  return created;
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

export async function listGrants(userId: string): Promise<GrantRow[]> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`${SELECT_GRANT} WHERE g.user_id = ${userId} ORDER BY g.created_at DESC`)) as unknown as DbGrantRow[];
  return rows.map(toGrant);
}

export async function renameGrant(userId: string, id: string, label: string): Promise<boolean> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`
    UPDATE oauth_consents SET label = ${sanitizeLabel(label)}, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId}
    RETURNING id
  `)) as unknown as { id: string }[];
  return rows.length > 0;
}

/**
 * Deletes the grant inside `tx`, which cascades to its codes and tokens.
 * `userId` null = no owner check (internal callers). The caller
 * rechecks open connections after commit.
 */
export async function deleteGrant(tx: Pick<typeof db, 'execute'>, userId: string | null, id: string): Promise<boolean> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await tx.execute(sql`
    DELETE FROM oauth_consents
    WHERE id = ${id} AND (${userId}::text IS NULL OR user_id = ${userId})
    RETURNING id
  `)) as unknown as unknown[];
  return rows.length > 0;
}

/** Revokes the grant and closes its open connections. */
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

/**
 * Narrows the person's grant to `scopes`, in place, under the grant lock that
 * rotation takes. 'not_found' when it isn't theirs; 'wider' when `scopes` is
 * empty or holds anything the grant lacks (widening goes through consent).
 * Open connections recheck after commit, so they lose the removed scopes.
 */
export async function narrowGrant(
  userId: string,
  id: string,
  scopes: readonly ApiTokenScope[],
): Promise<'ok' | 'not_found' | 'wider'> {
  const outcome = await db.transaction(async (tx) => {
    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const locked = (await tx.execute(sql`
      SELECT id FROM oauth_consents WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
    `)) as unknown as unknown[];
    if (locked.length === 0) return 'not_found' as const;
    const grant = await getGrant(id, tx);
    if (!grant) throw new Error(`grant ${id} was locked but could not be read`);
    if (scopes.length === 0 || !covers(grant.scopes, scopes)) return 'wider' as const;
    await tx.execute(sql`
      UPDATE oauth_consents SET scopes = ${JSON.stringify(scopes)}::jsonb, updated_at = now() WHERE id = ${id}
    `);
    return 'ok' as const;
  });
  if (outcome === 'ok') await recheckAccess({ grantId: id });
  return outcome;
}
