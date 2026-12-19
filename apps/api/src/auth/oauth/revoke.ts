import type { Env, Hono } from 'hono';

import { sql } from 'drizzle-orm';

import { db } from '../../db/client.ts';
import { recheckAccess } from '../revocation.ts';
import { lockGrant } from './token.ts';
import { ACCESS_TOKEN_PREFIX, REFRESH_TOKEN_PREFIX, hashHex } from './tokens.ts';

/** RFC 7009. Revokes only the presented token's login: a refresh token takes
 *  its rotation family with it, and the access tokens issued to that family.
 *  Other logins under the same grant keep working; the whole grant is revoked
 *  from Settings (DELETE /api/authorizations). */
export function registerOAuthRevocationRoute<E extends Env>(app: Hono<E>): void {
  app.post('/oauth/revoke', async (c) => {
    const body = new URLSearchParams(await c.req.text());
    const token = body.get('token') ?? '';
    const tokenHash = hashHex(token);
    let revoked: { token_hash: string }[] = [];
    if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
      revoked = await db.transaction(async (tx) => {
        // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
        const [presented] = (await tx.execute(
          sql`SELECT family_id, grant_id FROM oauth_refresh_tokens WHERE token_hash = ${tokenHash}`,
        )) as unknown as { family_id: string; grant_id: string | null }[];
        if (!presented) return [];
        // Under the grant lock a rotation in flight has committed, so its new
        // refresh and access tokens are in the family when we revoke it.
        if (presented.grant_id) await lockGrant(tx, presented.grant_id);
        await tx.execute(sql`
          UPDATE oauth_refresh_tokens SET revoked_at = now()
          WHERE family_id = ${presented.family_id} AND revoked_at IS NULL
        `);
        // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
        return (await tx.execute(sql`
          DELETE FROM oauth_access_tokens WHERE family_id = ${presented.family_id} RETURNING token_hash
        `)) as unknown as { token_hash: string }[];
      });
    } else if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
      // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
      revoked = (await db.execute(
        sql`DELETE FROM oauth_access_tokens WHERE token_hash = ${tokenHash} RETURNING token_hash`,
      )) as unknown as { token_hash: string }[];
    }
    for (const row of revoked) await recheckAccess({ credentialHash: row.token_hash });
    // Unknown tokens: 200 per RFC 7009.
    return c.body(null, 200);
  });
}
