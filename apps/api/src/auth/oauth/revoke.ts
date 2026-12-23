import type { Database } from '@primer/db';
import type { Env, Hono } from 'hono';

import { recheckAccess } from '../revocation.ts';
import { ACCESS_TOKEN_PREFIX, REFRESH_TOKEN_PREFIX, hashHex } from './tokens.ts';

/** RFC 7009. Revokes only the presented token's login: a refresh token takes
 *  its rotation family with it, and the access tokens issued to that family.
 *  Other logins under the same grant keep working; the whole grant is revoked
 *  from Settings (DELETE /api/authorizations). */
export function registerOAuthRevocationRoute<E extends Env>(app: Hono<E>, opts: { db: Database }): void {
  app.post('/oauth/revoke', async (c) => {
    const body = new URLSearchParams(await c.req.text());
    const token = body.get('token') ?? '';
    const tokenHash = hashHex(token);
    let revoked: string[] = [];
    if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
      revoked = await opts.db.oauth.refreshTokens.revokeFamilyByTokenHash({ tokenHash });
    } else if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
      revoked = await opts.db.oauth.accessTokens.deleteByHash({ tokenHash });
    }
    for (const credentialHash of revoked) await recheckAccess({ credentialHash });
    // Unknown tokens: 200 per RFC 7009.
    return c.body(null, 200);
  });
}
