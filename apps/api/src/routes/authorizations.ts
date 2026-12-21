import type { Hono } from 'hono';

import { sql } from 'drizzle-orm';
import { z } from 'zod';

import type { ApiTokenScope, AuthorizationsListResponse, AuthorizationSummary } from '@polygonlabs/primer-api-types';

import { AuthorizationKind, UpdateAuthorizationRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type {GrantRow} from '../auth/oauth/grants.ts';
import type { Refusal } from '../lib/validate.ts';

import { REDIRECT_URI_ALLOWLIST } from '../auth/oauth/clients.ts';
import { grantLabel, listGrants, narrowGrant, renameGrant, revokeGrant  } from '../auth/oauth/grants.ts';
import { db } from '../db/client.ts';
import { sanitizeLabel } from '../lib/actors.ts';
import { validate, validateJsonBody } from '../lib/validate.ts';
import { fineScopes, listTokensForUser, revokeTokenForUser } from './tokenSummary.ts';

const NOT_FOUND: Refusal = { status: 404, body: { error: 'not_found' } };
const INVALID_REQUEST: Refusal = { status: 400, body: { error: 'invalid_request' } };
const INVALID_LABEL: Refusal = { status: 400, body: { error: 'invalid_label' } };
const INVALID_SCOPES: Refusal = { status: 400, body: { error: 'invalid_scopes' } };

/**
 * The PATCH body as this server reads it: the wire schema, with the label
 * cleaned (sanitizeLabel) and refused when nothing is left. Cleaning is done
 * here, in the schema, rather than after it, so a body with an empty label
 * and bad scopes is answered for the label, as the label is checked first.
 */
const PatchBody = UpdateAuthorizationRequest.safeExtend({
  label: z
    .string()
    .transform(sanitizeLabel)
    .refine((label) => label !== '')
    .optional(),
});

/**
 * The refusal for a PATCH body that fails PatchBody: a body that is not an
 * object, or that names neither field, is an invalid request; otherwise the
 * label is answered before the scopes. A schema issue only selects which
 * literal is sent.
 */
function patchRefusal(error: z.ZodError): Refusal {
  if (error.issues.some((issue) => issue.path.length === 0)) return INVALID_REQUEST;
  return error.issues.some((issue) => issue.path[0] === 'label') ? INVALID_LABEL : INVALID_SCOPES;
}

const AuthorizationParams = z.object({ kind: AuthorizationKind, id: z.string() });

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
export function registerAuthorizationRoutes(app: Hono<{ Variables: AppVariables }>, _deps: AppDeps): void {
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
    const params = await validate(c, { schema: AuthorizationParams, value: c.req.param(), refusal: NOT_FOUND });
    if (!params.ok) return params.response;
    const { kind, id } = params.data;
    const body = await validateJsonBody(c, { schema: PatchBody, malformed: INVALID_REQUEST, invalid: patchRefusal });
    if (!body.ok) return body.response;
    const { label } = body.data;
    let scopes: ApiTokenScope[] | undefined;
    if (body.data.scopes !== undefined) {
      if (kind !== 'oauth_grant') return c.json(INVALID_SCOPES.body, INVALID_SCOPES.status);
      scopes = fineScopes(body.data.scopes);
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
    const params = await validate(c, { schema: AuthorizationParams, value: c.req.param(), refusal: NOT_FOUND });
    if (!params.ok) return params.response;
    const { kind, id } = params.data;
    const userId = c.get('user').id;
    const found = kind === 'oauth_grant' ? await revokeGrant(userId, id) : await revokeTokenForUser(userId, id);
    return found ? c.json({ ok: true }, 200) : c.json({ error: 'not_found' }, 404);
  });
}
