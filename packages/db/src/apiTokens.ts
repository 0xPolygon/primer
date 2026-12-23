import { and, asc, count, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { apiTokens, users } from './schema.ts';

/** A token as its owner's lists show it; never the hash. */
export interface ApiTokenRow {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[] | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** The user and token a live token hash resolves to. */
export interface LiveTokenLookup {
  userId: string;
  email: string;
  displayName: string;
  tokenId: string;
  tokenName: string;
  scopes: string[] | null;
}

export interface ApiTokensModule {
  /** The token with this hash and its user, while the token is neither
   *  revoked nor expired (on the database clock); null otherwise. */
  findLiveByHash(params: { tokenHash: string }): Promise<LiveTokenLookup | null>;
  /** Sets last_used_at to now, at most once a minute per token (throttled on
   *  the database clock). */
  touchLastUsed(params: { tokenId: string }): Promise<void>;
  /** The user's tokens, revoked and expired ones included, newest first. */
  listTokensForUser(params: { userId: string }): Promise<ApiTokenRow[]>;
  /** The tokens of several users (a non-empty list) in one query, newest
   *  first. */
  listTokensForUsers(params: { userIds: string[] }): Promise<(ApiTokenRow & { userId: string })[]>;
  /** Stores a token unless the user already holds `maxActive` live ones.
   *  The count and the insert are two statements with no lock between them. */
  mintForUser(params: {
    id: string;
    userId: string;
    name: string;
    tokenHash: string;
    tokenPrefix: string;
    scopes: string[];
    createdAt: Date;
    expiresAt: Date | null;
    maxActive: number;
  }): Promise<'ok' | 'token_limit'>;
  /** Revokes a token the user owns and returns its hash; null when the user
   *  owns no token with the id. A token already revoked is found too: its
   *  hash is returned and it stays revoked as it was. */
  revokeTokenForUser(params: { userId: string; tokenId: string }): Promise<{ tokenHash: string } | null>;
  /** Renames a live (unrevoked) token the user owns; false when there is
   *  none. */
  renameTokenForUser(params: { userId: string; tokenId: string; name: string }): Promise<boolean>;
  /** The principal's keys, revoked and expired ones included, oldest first. */
  listForPrincipal(params: { principalId: string }): Promise<ProvisionedKeyRow[]>;
  /** Marks the key revoked at `revokedAt`; 'unchanged' when it already was,
   *  'not_found' when no key has the id. Two statements, no transaction. */
  revokeKey(params: { keyId: string; revokedAt: Date }): Promise<'revoked' | 'unchanged' | 'not_found'>;
}

/** A key the way the provisioning listing shows it. */
export interface ProvisionedKeyRow {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[] | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

const tokenColumns = {
  id: apiTokens.id,
  name: apiTokens.name,
  tokenPrefix: apiTokens.tokenPrefix,
  scopes: apiTokens.scopes,
  createdAt: apiTokens.createdAt,
  lastUsedAt: apiTokens.lastUsedAt,
  expiresAt: apiTokens.expiresAt,
  revokedAt: apiTokens.revokedAt,
};

export function createApiTokensModule({ db }: DatabaseInternals): ApiTokensModule {
  return {
    async findLiveByHash({ tokenHash }) {
      const [row] = await db
        .select({
          userId: users.id,
          email: users.email,
          displayName: users.displayName,
          tokenId: apiTokens.id,
          tokenName: apiTokens.name,
          scopes: apiTokens.scopes,
        })
        .from(apiTokens)
        .innerJoin(users, eq(users.id, apiTokens.userId))
        .where(
          and(
            eq(apiTokens.tokenHash, tokenHash),
            isNull(apiTokens.revokedAt),
            or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, sql`now()`)),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async touchLastUsed({ tokenId }) {
      await db
        .update(apiTokens)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(apiTokens.id, tokenId),
            or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, sql`now() - interval '60 seconds'`)),
          ),
        );
    },

    async listTokensForUser({ userId }) {
      return db.select(tokenColumns).from(apiTokens).where(eq(apiTokens.userId, userId)).orderBy(desc(apiTokens.createdAt));
    },

    async listTokensForUsers({ userIds }) {
      return db
        .select({ userId: apiTokens.userId, ...tokenColumns })
        .from(apiTokens)
        .where(inArray(apiTokens.userId, userIds))
        .orderBy(desc(apiTokens.createdAt));
    },

    async mintForUser({ id, userId, name, tokenHash, tokenPrefix, scopes, createdAt, expiresAt, maxActive }) {
      const [active] = await db
        .select({ count: count() })
        .from(apiTokens)
        .where(
          and(
            eq(apiTokens.userId, userId),
            isNull(apiTokens.revokedAt),
            or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, sql`now()`)),
          ),
        );
      if ((active?.count ?? 0) >= maxActive) return 'token_limit';
      await db.insert(apiTokens).values({ id, userId, name, tokenHash, tokenPrefix, scopes, createdAt, expiresAt });
      return 'ok';
    },

    async revokeTokenForUser({ userId, tokenId }) {
      const [found] = await db
        .select({ id: apiTokens.id, tokenHash: apiTokens.tokenHash })
        .from(apiTokens)
        .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)))
        .limit(1);
      if (!found) return null;
      await db
        .update(apiTokens)
        .set({ revokedAt: sql`now()` })
        .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)));
      return { tokenHash: found.tokenHash };
    },

    async renameTokenForUser({ userId, tokenId, name }) {
      const rows = await db
        .update(apiTokens)
        .set({ name })
        .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
        .returning({ id: apiTokens.id });
      return rows.length > 0;
    },

    async listForPrincipal({ principalId }) {
      return db
        .select({
          id: apiTokens.id,
          name: apiTokens.name,
          tokenPrefix: apiTokens.tokenPrefix,
          scopes: apiTokens.scopes,
          expiresAt: apiTokens.expiresAt,
          revokedAt: apiTokens.revokedAt,
        })
        .from(apiTokens)
        .where(eq(apiTokens.userId, principalId))
        .orderBy(asc(apiTokens.createdAt));
    },

    async revokeKey({ keyId, revokedAt }) {
      const revoked = await db
        .update(apiTokens)
        .set({ revokedAt })
        .where(and(eq(apiTokens.id, keyId), isNull(apiTokens.revokedAt)))
        .returning({ id: apiTokens.id });
      if (revoked.length > 0) return 'revoked';
      const [row] = await db.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.id, keyId));
      return row ? 'unchanged' : 'not_found';
    },
  };
}
