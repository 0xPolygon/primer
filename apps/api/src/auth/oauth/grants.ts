import type { Database, OAuthGrant } from '@primer/db';

import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import { sanitizeLabel } from '../../lib/actors.ts';
import { recheckAccess } from '../revocation.ts';

export type ResourcePath = '/' | '/mcp';

type Grants = Database['oauth']['grants'];

/** An OAuth grant: one per (user, client). Its client and resource never
 *  change. Approving a different scope set replaces it with a new grant;
 *  settings may narrow it in place (narrowGrant). */
export type GrantRow = OAuthGrant;

/** The label to show: the person's name for the grant, else the client's. */
export function grantLabel(g: Pick<GrantRow, 'label' | 'clientName'>): string {
  return sanitizeLabel(g.label) || sanitizeLabel(g.clientName);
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
  grants: Grants;
  userId: string;
  clientId: string;
  label: string;
  scopes: readonly ApiTokenScope[];
  resourcePath: ResourcePath;
}): Promise<GrantRow> {
  const { grants } = input;
  if (input.scopes.length === 0) throw new Error('a grant needs at least one scope');
  const label = sanitizeLabel(input.label);
  const existing = await grants.findGrant({ userId: input.userId, clientId: input.clientId });
  if (existing && existing.resourcePath === input.resourcePath && sameSet(existing.scopes, input.scopes)) {
    await grants.updateLabel({ grantId: existing.id, label });
    return { ...existing, label };
  }
  if (existing) await revokeGrant({ grants, userId: null, grantId: existing.id });
  const id = uuidv7();
  await grants.insertGrant({
    id,
    userId: input.userId,
    clientId: input.clientId,
    scopes: input.scopes,
    label,
    resourcePath: input.resourcePath,
  });
  const created = await grants.getGrant({ grantId: id });
  if (!created) throw new Error(`grant ${id} was not found after it was inserted`);
  return created;
}

/** The user's grant for this client when it allows `scopes` on `resourcePath`. */
export async function findCoveringGrant({
  grants,
  userId,
  clientId,
  resourcePath,
  scopes,
}: {
  grants: Grants;
  userId: string;
  clientId: string;
  resourcePath: ResourcePath;
  scopes: readonly ApiTokenScope[];
}): Promise<GrantRow | null> {
  const g = await grants.findGrant({ userId, clientId });
  return g && g.resourcePath === resourcePath && covers(g.scopes, scopes) ? g : null;
}

export async function renameGrant({
  grants,
  userId,
  grantId,
  label,
}: {
  grants: Grants;
  userId: string;
  grantId: string;
  label: string;
}): Promise<boolean> {
  return grants.renameGrant({ userId, grantId, label: sanitizeLabel(label) });
}

/** Revokes the grant and closes its open connections. `userId` null = no
 *  owner check (internal callers). */
export async function revokeGrant({
  grants,
  userId,
  grantId,
}: {
  grants: Grants;
  userId: string | null;
  grantId: string;
}): Promise<boolean> {
  const deleted = await grants.revokeGrant({ userId, grantId });
  if (deleted) await recheckAccess({ grantId });
  return deleted;
}

/** Notes use; throttled to one write a minute. Fire and forget. */
export function touchGrant({ grants, grantId }: { grants: Grants; grantId: string }): void {
  void grants.touchGrant({ grantId }).catch(() => undefined);
}

/**
 * Narrows the person's grant to `scopes`, in place, under the grant lock that
 * rotation takes. 'not_found' when it isn't theirs; 'wider' when `scopes` is
 * empty or holds anything the grant lacks (widening goes through consent).
 * Open connections recheck after commit, so they lose the removed scopes.
 */
export async function narrowGrant({
  grants,
  userId,
  grantId,
  scopes,
}: {
  grants: Grants;
  userId: string;
  grantId: string;
  scopes: readonly ApiTokenScope[];
}): Promise<'ok' | 'not_found' | 'wider'> {
  const outcome = await grants.narrowGrant({ userId, grantId, scopes });
  if (outcome === 'ok') await recheckAccess({ grantId });
  return outcome;
}
