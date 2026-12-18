import type { Hono } from 'hono';

import { sql } from 'drizzle-orm';

import type { ApiTokenScope, AuthorizationsListResponse, AuthorizationSummary } from '@polygonlabs/primer-api-types';

import { canonicalScopes, expandBundles, isApiTokenScope, isConsentScope } from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';
import type {GrantRow} from '../auth/oauth/grants.ts';

import { REDIRECT_URI_ALLOWLIST } from '../auth/oauth/clients.ts';
import { grantLabel, listGrants, narrowGrant, renameGrant, revokeGrant  } from '../auth/oauth/grants.ts';
import { db } from '../db/client.ts';
import { sanitizeLabel } from '../lib/actors.ts';
import { listTokensForUser, revokeTokenForUser } from './tokenSummary.ts';

/** Bundle or fine names to fine scopes; null when any is unknown or none given. */
function parseScopeNames(raw: unknown): ApiTokenScope[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (!raw.every((s) => isApiTokenScope(s) || isConsentScope(s))) return null;
  return canonicalScopes([...raw.filter(isApiTokenScope), ...expandBundles(raw.filter(isConsentScope))]);
}

/**
 * The host a hosted platform instance's grant sends access to, when its client
 * registered an instance callback alone. Every instance shares the platform's
 * name, so the host is what tells two instances' grants apart. Decided from
 * the registered callback, not the config in force: registration admits no
 * other https callback outside the fixed allow-list, so the row stays the
 * same after the platform config changes or is removed.
 */
function platformHost(g: GrantRow): string | undefined {
  const [uri, ...others] = g.clientRedirectUris;
  if (!uri || others.length > 0 || !uri.startsWith('https://') || REDIRECT_URI_ALLOWLIST.includes(uri)) return undefined;
  return URL.parse(uri)?.host;
}

/**
 * The signed-in person's API keys and OAuth grants, listed together (GET),
 * renamed or narrowed (PATCH) and revoked (DELETE). All session only
 * (auth/scopes.ts): a bearer logs itself out through DELETE /api/tokens/:id
 * or /oauth/revoke.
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
      ...grants.map((g): AuthorizationSummary => {
        const host = platformHost(g);
        return {
          kind: 'oauth_grant',
          id: g.id,
          // An instance's grant never falls back to its registrant's text.
          label: host ? sanitizeLabel(g.label) || host : grantLabel(g),
          scopes: g.scopes,
          createdAt: g.createdAt.toISOString(),
          lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
          expiresAt: null,
          // A known platform client's registered name is the registrant's own
          // text, so it is not shown; the host is.
          ...(host ? { callbackHost: host } : { clientName: g.clientName }),
        };
      }),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const body: AuthorizationsListResponse = { authorizations };
    return c.json(body, 200);
  });

  // { label?, scopes? }. `scopes` narrows an OAuth grant to a non-empty subset
  // of what it holds; widening goes through consent, and keys keep theirs.
  app.patch('/api/authorizations/:kind/:id', async (c) => {
    const { kind, id } = c.req.param();
    if (kind !== 'api_key' && kind !== 'oauth_grant') return c.json({ error: 'not_found' }, 404);
    const raw = (await c.req.json().catch(() => null)) as { label?: unknown; scopes?: unknown } | null;
    if (raw === null || (raw.label === undefined && raw.scopes === undefined)) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const label = raw.label === undefined ? undefined : typeof raw.label === 'string' ? sanitizeLabel(raw.label) : '';
    if (label === '') return c.json({ error: 'invalid_label' }, 400);
    let scopes: ApiTokenScope[] | undefined;
    if (raw.scopes !== undefined) {
      if (kind !== 'oauth_grant') return c.json({ error: 'invalid_scopes' }, 400);
      scopes = parseScopeNames(raw.scopes) ?? undefined;
      if (!scopes) return c.json({ error: 'invalid_scopes' }, 400);
    }
    const userId = c.get('user').id;

    if (scopes) {
      const narrowed = await narrowGrant(userId, id, scopes);
      if (narrowed === 'not_found') return c.json({ error: 'not_found' }, 404);
      if (narrowed === 'wider') return c.json({ error: 'scopes_not_narrower' }, 400);
    }
    if (label !== undefined) {
      const found =
        kind === 'oauth_grant'
          ? await renameGrant(userId, id, label)
          // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
          : ((await db.execute(sql`
              UPDATE api_tokens SET name = ${label}
              WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
              RETURNING id
            `)) as unknown as unknown[]).length > 0;
      if (!found) return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ ok: true }, 200);
  });

  app.delete('/api/authorizations/:kind/:id', async (c) => {
    const { kind, id } = c.req.param();
    if (kind !== 'api_key' && kind !== 'oauth_grant') return c.json({ error: 'not_found' }, 404);
    const userId = c.get('user').id;
    const found = kind === 'oauth_grant' ? await revokeGrant(userId, id) : await revokeTokenForUser(userId, id);
    return found ? c.json({ ok: true }, 200) : c.json({ error: 'not_found' }, 404);
  });
}
