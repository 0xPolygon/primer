import { sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { grantProvenance } from '../../lib/provenance.ts';
import type { UserResolver } from '../resolver.ts';
import { normalizeStoredScopes } from '../scopes.ts';
import { grantForLegacy, grantLabel, LEGACY_GRANT_SCOPES, touchGrant } from './grants.ts';
import { ACCESS_TOKEN_PREFIX, hashHex } from './tokens.ts';

interface OAuthBearerRow {
  id: string;
  email: string;
  display_name: string;
  token_scopes: unknown;
  grant_id: string | null;
  grant_scopes: unknown;
  grant_label: string | null;
  resource_path: string | null;
  client_id: string;
  client_name: string;
}

/**
 * Resolves `Authorization: Bearer primer_oat_<...>` to a user.
 *
 * Falls through (returns null) when:
 *   - the header is missing or not `Bearer <...>`,
 *   - the token doesn't carry the `primer_oat_` prefix,
 *   - the hashed token matches no live row.
 *
 * The token acts with its grant's scopes narrowed by its own. A token minted
 * before grants existed (no grant_id; drains at its 1 h TTL) holds read +
 * write + share, and is attributed to the user's grant for its client, so
 * it can still edit what it writes.
 */
export function makeOAuthBearerResolver(): UserResolver {
  return async (c) => {
    const header = c.req.header('authorization');
    if (!header) return null;
    if (!header.startsWith('Bearer ')) return null;
    const token = header.slice('Bearer '.length).trim();
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;

    const tokenHash = hashHex(token);
    const rows = (await db.execute(sql`
      SELECT u.id, u.email, u.display_name, t.scopes AS token_scopes, t.grant_id,
             g.scopes AS grant_scopes, g.label AS grant_label,
             COALESCE(g.resource_path, t.resource_path) AS resource_path, t.client_id, cl.client_name
      FROM oauth_access_tokens t
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN oauth_clients cl ON cl.client_id = t.client_id
      LEFT JOIN oauth_consents g ON g.id = t.grant_id
      WHERE t.token_hash = ${tokenHash}
        AND t.expires_at > now()
      LIMIT 1
    `)) as unknown as OAuthBearerRow[];

    const row = rows[0];
    if (!row) return null;

    const tokenScopes = normalizeStoredScopes(row.token_scopes, 'oauth');
    const legacy = row.grant_id === null ? await grantForLegacy(row.id, row.client_id) : null;
    const grantId = row.grant_id ?? legacy?.id ?? null;
    const scopes =
      row.grant_id === null
        ? [...LEGACY_GRANT_SCOPES]
        : normalizeStoredScopes(row.grant_scopes, 'oauth').filter((s) => tokenScopes.includes(s));
    const label = grantLabel({ label: row.grant_label ?? legacy?.label ?? '', clientName: row.client_name });
    const via = grantProvenance(row.id, { id: grantId, label, scopes });

    if (grantId !== null) touchGrant(grantId);
    c.set('authMethod', 'bearer');
    c.set('tokenScopes', scopes);
    c.set('authorization', {
      kind: 'oauth_grant',
      id: grantId,
      label,
      resourcePath: row.resource_path === '/' ? '/' : '/mcp',
    });
    return { id: row.id, email: row.email, displayName: row.display_name, via };
  };
}
