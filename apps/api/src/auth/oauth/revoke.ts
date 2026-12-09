import type { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { recheckAccess } from '../revocation.ts';
import { ACCESS_TOKEN_PREFIX, REFRESH_TOKEN_PREFIX, hashHex } from './tokens.ts';

/** RFC 7009. Revokes only the presented token: a refresh token takes its
 *  rotation family with it. Other logins under the same grant keep working;
 *  the whole grant is revoked from Settings (DELETE /api/authorizations). */
export function registerOAuthRevocationRoute(app: Hono): void {
  app.post('/oauth/revoke', async (c) => {
    const body = new URLSearchParams(await c.req.text());
    const token = body.get('token') ?? '';
    const tokenHash = hashHex(token);
    if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
      await db.execute(sql`
        UPDATE oauth_refresh_tokens SET revoked_at = now()
        WHERE family_id IN (SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = ${tokenHash})
          AND revoked_at IS NULL
      `);
    } else if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
      await db.execute(sql`DELETE FROM oauth_access_tokens WHERE token_hash = ${tokenHash}`);
      await recheckAccess({ credentialHash: tokenHash });
    }
    // Unknown tokens: 200 per RFC 7009.
    return c.body(null, 200);
  });
}
