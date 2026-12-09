import type { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { recheckAccess } from '../revocation.ts';
import { grantForLegacy, revokeGrant } from './grants.ts';
import { ACCESS_TOKEN_PREFIX, REFRESH_TOKEN_PREFIX, hashHex } from './tokens.ts';

/** RFC 7009. Any token of a grant revokes the whole grant: its tokens,
 *  codes and open connections, on every replica. */
export function registerOAuthRevocationRoute(app: Hono): void {
  app.post('/oauth/revoke', async (c) => {
    const body = new URLSearchParams(await c.req.text());
    const token = body.get('token') ?? '';
    const table = token.startsWith(REFRESH_TOKEN_PREFIX)
      ? sql`oauth_refresh_tokens`
      : token.startsWith(ACCESS_TOKEN_PREFIX)
        ? sql`oauth_access_tokens`
        : null;
    // Unknown tokens: 200 per RFC 7009.
    if (!table) return c.body(null, 200);

    const tokenHash = hashHex(token);
    const rows = (await db.execute(sql`
      SELECT grant_id AS "grantId", user_id AS "userId", client_id AS "clientId"
      FROM ${table} WHERE token_hash = ${tokenHash} LIMIT 1
    `)) as unknown as { grantId: string | null; userId: string; clientId: string }[];
    const row = rows[0];
    if (!row) return c.body(null, 200);

    const grantId = row.grantId ?? (await grantForLegacy(row.userId, row.clientId))?.id;
    if (grantId) {
      await revokeGrant(null, grantId);
    } else {
      // A token with no grant at all (pre-grant, never consented).
      if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
        await db.execute(sql`
          UPDATE oauth_refresh_tokens SET revoked_at = now()
          WHERE family_id IN (SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = ${tokenHash})
            AND revoked_at IS NULL
        `);
      } else {
        await db.execute(sql`DELETE FROM oauth_access_tokens WHERE token_hash = ${tokenHash}`);
        await recheckAccess({ credentialHash: tokenHash });
      }
    }
    return c.body(null, 200);
  });
}
