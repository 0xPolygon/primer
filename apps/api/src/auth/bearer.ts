import { sql } from 'drizzle-orm';

import { BearerAuthorization } from '@polygonlabs/primer-api-types';

import type { UserResolver } from './resolver.ts';

import { db } from '../db/client.ts';
import { keyProvenance } from '../lib/provenance.ts';
import { parseStoredScopes } from './scopes.ts';
import { hashToken, TOKEN_PREFIX } from './tokens.ts';

interface BearerLookupRow {
  id: string;
  email: string;
  display_name: string;
  token_id: string;
  token_name: string;
  scopes: string[] | null;
}

/**
 * Fire-and-forget update of `last_used_at` on a successful bearer resolution.
 * Throttled DB-side: only writes when the existing value is null or older than 60s.
 * Mirrors the pattern in `refreshSessionIfStale` (session.ts:79).
 */
function touchTokenLastUsed(tokenId: string): void {
  void db
    .execute(
      sql`
        UPDATE api_tokens
        SET last_used_at = now()
        WHERE id = ${tokenId}
          AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')
      `
    )
    .catch(() => undefined);
}

/**
 * Resolves the request's `Authorization: Bearer <token>` header to a user.
 *
 * Returns null when:
 *   - the header is missing,
 *   - the header is not `Bearer <something>`,
 *   - the token doesn't carry the `primer_pat_` prefix,
 *   - the hashed token matches no live row (unknown, revoked, or expired),
 *   - the key holds no recognised scope (refused, never read as access).
 *
 * On success: sets `authMethod='bearer'` on the Hono context and returns the user.
 */
export function makeBearerResolver(): UserResolver {
  return async (c) => {
    const bearer = BearerAuthorization.safeParse(c.req.header('authorization'));
    if (!bearer.success) return null;
    const token = bearer.data;
    if (!token.startsWith(TOKEN_PREFIX)) return null;

    const tokenHash = hashToken(token);
    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const rows = (await db.execute(sql`
      SELECT u.id, u.email, u.display_name, t.id AS token_id, t.name AS token_name, t.scopes
      FROM api_tokens t
      INNER JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ${tokenHash}
        AND t.revoked_at IS NULL
        AND (t.expires_at IS NULL OR t.expires_at > now())
      LIMIT 1
    `)) as unknown as BearerLookupRow[];

    const row = rows[0];
    if (!row) return null;
    const scopes = parseStoredScopes(row.scopes);
    if (scopes.length === 0) return null;

    touchTokenLastUsed(row.token_id);
    const via = keyProvenance(row.id, { id: row.token_id, name: row.token_name });
    c.set('authMethod', 'bearer');
    c.set('tokenScopes', scopes);
    c.set('authorization', { kind: 'api_key', id: row.token_id, label: via.label ?? '' });
    return { id: row.id, email: row.email, displayName: row.display_name, via };
  };
}

/** A Primer credential (PAT or OAuth access token) in the Authorization header. */
export function hasPrimerBearer(header: string | undefined | null): boolean {
  return !!header && /^Bearer\s+primer_/.test(header);
}

/**
 * Composes resolvers by trying them in order. Returns the first non-null user;
 * short-circuits so later resolvers never run when an earlier one wins.
 *
 * A request carrying a Primer bearer resolves through that bearer or not at
 * all: a revoked or unknown token never falls back to the session cookie
 * sent alongside it.
 */
export function composeResolvers(...resolvers: UserResolver[]): UserResolver {
  return async (c) => {
    const bearerOnly = hasPrimerBearer(c.req.header('authorization'));
    for (const r of resolvers) {
      const u = await r(c);
      if (!u) continue;
      return bearerOnly && c.get('authMethod') !== 'bearer' ? null : u;
    }
    return null;
  };
}
