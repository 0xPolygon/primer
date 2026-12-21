import type { Database } from '@primer/db';

import { BearerAuthorization } from '@polygonlabs/primer-api-types';

import type { UserResolver } from '../resolver.ts';

import { grantProvenance } from '../../lib/provenance.ts';
import { parseStoredScopes } from '../scopes.ts';
import { grantLabel, touchGrant } from './grants.ts';
import { ACCESS_TOKEN_PREFIX, hashHex } from './tokens.ts';

/**
 * Resolves `Authorization: Bearer primer_oat_<...>` to a user.
 *
 * Falls through (returns null) when:
 *   - the header is missing or not `Bearer <...>`,
 *   - the token doesn't carry the `primer_oat_` prefix,
 *   - the hashed token matches no live row under a live grant,
 *   - the grant narrowed by the token holds no recognised scope.
 *
 * The token acts with its grant's scopes narrowed by its own, so narrowing a
 * grant in settings applies to its live tokens at once.
 */
export function makeOAuthBearerResolver(opts: { db: Database }): UserResolver {
  return async (c) => {
    const bearer = BearerAuthorization.safeParse(c.req.header('authorization'));
    if (!bearer.success) return null;
    const token = bearer.data;
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;

    const tokenHash = hashHex(token);
    const row = await opts.db.oauth.accessTokens.findLiveByHash({ tokenHash });
    if (!row) return null;
    // The lookup joins the grant, so a token it finds always names one.
    if (row.grantId === null) return null;

    const tokenScopes = parseStoredScopes(row.tokenScopes);
    const scopes = parseStoredScopes(row.grantScopes).filter((s) => tokenScopes.includes(s));
    if (scopes.length === 0) return null;
    const label = grantLabel({ label: row.grantLabel, clientName: row.clientName });
    const via = grantProvenance(row.userId, { id: row.grantId, label });

    touchGrant({ grants: opts.db.oauth.grants, grantId: row.grantId });
    c.set('authMethod', 'bearer');
    c.set('tokenScopes', scopes);
    c.set('authorization', {
      kind: 'oauth_grant',
      id: row.grantId,
      label,
      resourcePath: row.grantResourcePath === '/' ? '/' : '/mcp',
    });
    return { id: row.userId, email: row.email, displayName: row.displayName, via };
  };
}
