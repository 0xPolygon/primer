import { sql } from 'drizzle-orm';

import { BearerAuthorization } from '@polygonlabs/primer-api-types';

import type { UserResolver } from '../resolver.ts';

import { db } from '../../db/client.ts';
import { grantProvenance } from '../../lib/provenance.ts';
import { parseStoredScopes } from '../scopes.ts';
import { grantLabel, touchGrant } from './grants.ts';
import { ACCESS_TOKEN_PREFIX, hashHex } from './tokens.ts';

interface OAuthBearerRow {
  id: string;
  email: string;
  display_name: string;
  token_scopes: unknown;
  grant_id: string;
  grant_scopes: unknown;
  grant_label: string;
  resource_path: string;
  client_name: string;
}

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
export function makeOAuthBearerResolver(): UserResolver {
  return async (c) => {
    const bearer = BearerAuthorization.safeParse(c.req.header('authorization'));
    if (!bearer.success) return null;
    const token = bearer.data;
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;

    const tokenHash = hashHex(token);
    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const rows = (await db.execute(sql`
      SELECT u.id, u.email, u.display_name, t.scopes AS token_scopes, t.grant_id,
             g.scopes AS grant_scopes, g.label AS grant_label, g.resource_path, cl.client_name
      FROM oauth_access_tokens t
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN oauth_clients cl ON cl.client_id = t.client_id
      INNER JOIN oauth_consents g ON g.id = t.grant_id
      WHERE t.token_hash = ${tokenHash}
        AND t.expires_at > now()
      LIMIT 1
    `)) as unknown as OAuthBearerRow[];

    const row = rows[0];
    if (!row) return null;

    const tokenScopes = parseStoredScopes(row.token_scopes);
    const scopes = parseStoredScopes(row.grant_scopes).filter((s) => tokenScopes.includes(s));
    if (scopes.length === 0) return null;
    const label = grantLabel({ label: row.grant_label, clientName: row.client_name });
    const via = grantProvenance(row.id, { id: row.grant_id, label });

    touchGrant(row.grant_id);
    c.set('authMethod', 'bearer');
    c.set('tokenScopes', scopes);
    c.set('authorization', {
      kind: 'oauth_grant',
      id: row.grant_id,
      label,
      resourcePath: row.resource_path === '/' ? '/' : '/mcp',
    });
    return { id: row.id, email: row.email, displayName: row.display_name, via };
  };
}
