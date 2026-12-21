import type { Database } from '@primer/db';

import { BearerAuthorization } from '@polygonlabs/primer-api-types';

import type { UserResolver } from './resolver.ts';

import { keyProvenance } from '../lib/provenance.ts';
import { parseStoredScopes } from './scopes.ts';
import { hashToken, TOKEN_PREFIX } from './tokens.ts';

/**
 * Fire-and-forget update of `last_used_at` on a successful bearer resolution.
 * Throttled DB-side: only writes when the existing value is null or older than 60s.
 * Mirrors the pattern in `refreshSessionIfStale` (session.ts:79).
 */
function touchTokenLastUsed({ apiTokens, tokenId }: { apiTokens: Database['apiTokens']; tokenId: string }): void {
  void apiTokens.touchLastUsed({ tokenId }).catch(() => undefined);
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
export function makeBearerResolver(opts: { db: Database }): UserResolver {
  return async (c) => {
    const bearer = BearerAuthorization.safeParse(c.req.header('authorization'));
    if (!bearer.success) return null;
    const token = bearer.data;
    if (!token.startsWith(TOKEN_PREFIX)) return null;

    const tokenHash = hashToken(token);
    const row = await opts.db.apiTokens.findLiveByHash({ tokenHash });
    if (!row) return null;
    const scopes = parseStoredScopes(row.scopes);
    if (scopes.length === 0) return null;

    touchTokenLastUsed({ apiTokens: opts.db.apiTokens, tokenId: row.tokenId });
    const via = keyProvenance(row.userId, { id: row.tokenId, name: row.tokenName });
    c.set('authMethod', 'bearer');
    c.set('tokenScopes', scopes);
    c.set('authorization', { kind: 'api_key', id: row.tokenId, label: via.label ?? '' });
    return { id: row.userId, email: row.email, displayName: row.displayName, via };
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
