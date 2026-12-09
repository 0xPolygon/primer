import type { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type { AuthorizationsListResponse, AuthorizationSummary } from '@polygonlabs/primer-api-types';
import type { AppVariables } from '../app.ts';
import { db } from '../db/client.ts';
import { sanitizeLabel } from '../lib/actors.ts';
import { grantLabel, listGrants, renameGrant, revokeGrant } from '../auth/oauth/grants.ts';
import { listTokensForUser, revokeTokenForUser } from './tokenSummary.ts';

/**
 * API keys and OAuth grants, listed together (GET), renamed (PATCH, session
 * only) and revoked (DELETE; a bearer may revoke only itself).
 */
export function registerAuthorizationRoutes(app: Hono<{ Variables: AppVariables }>): void {
  app.get('/api/authorizations', async (c) => {
    const userId = c.get('user').id;
    const [keys, grants] = await Promise.all([listTokensForUser(userId), listGrants(userId)]);
    const authorizations: AuthorizationSummary[] = [
      ...keys
        .filter((k) => k.revokedAt === null)
        .map((k): AuthorizationSummary => ({
          kind: 'api_key',
          id: k.id,
          label: k.name,
          scopes: k.scopes,
          createdAt: k.createdAt,
          lastUsedAt: k.lastUsedAt,
          expiresAt: k.expiresAt,
          tokenPrefix: k.tokenPrefix,
        })),
      ...grants.map((g): AuthorizationSummary => ({
        kind: 'oauth_grant',
        id: g.id,
        label: grantLabel(g),
        scopes: g.scopes,
        createdAt: g.createdAt.toISOString(),
        lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
        expiresAt: null,
        clientName: g.clientName,
      })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    // A bearer sees only its own authorization, never its siblings.
    const self = c.get('authorization');
    const visible = self ? authorizations.filter((a) => a.kind === self.kind && a.id === self.id) : authorizations;
    const body: AuthorizationsListResponse = { authorizations: visible };
    return c.json(body, 200);
  });

  app.patch('/api/authorizations/:kind/:id', async (c) => {
    const { kind, id } = c.req.param();
    if (kind !== 'api_key' && kind !== 'oauth_grant') return c.json({ error: 'not_found' }, 404);
    const raw = (await c.req.json().catch(() => null)) as { label?: unknown } | null;
    const label = typeof raw?.label === 'string' ? sanitizeLabel(raw.label) : '';
    if (label === '') return c.json({ error: 'invalid_label' }, 400);
    const userId = c.get('user').id;
    const found =
      kind === 'oauth_grant'
        ? await renameGrant(userId, id, label)
        : ((await db.execute(sql`
            UPDATE api_tokens SET name = ${label}
            WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
            RETURNING id
          `)) as unknown as unknown[]).length > 0;
    return found ? c.json({ ok: true }, 200) : c.json({ error: 'not_found' }, 404);
  });

  app.delete('/api/authorizations/:kind/:id', async (c) => {
    const { kind, id } = c.req.param();
    if (kind !== 'api_key' && kind !== 'oauth_grant') return c.json({ error: 'not_found' }, 404);
    const self = c.get('authorization');
    if (self && !(self.kind === kind && self.id === id)) return c.json({ error: 'forbidden' }, 403);
    const userId = c.get('user').id;
    const found = kind === 'oauth_grant' ? await revokeGrant(userId, id) : await revokeTokenForUser(userId, id);
    return found ? c.json({ ok: true }, 200) : c.json({ error: 'not_found' }, 404);
  });
}
