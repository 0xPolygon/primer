import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import type { Tx } from '../events.ts';
import type { DatabaseInternals } from '../internal.ts';
import type { OAuthGrant, ResourcePath } from './grants.ts';

import {
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthClients,
  oauthGrants,
  oauthRefreshTokens,
  users,
} from '../schema.ts';
import { deleteGrant, lockGrant, scopesWithin } from './grants.ts';

/** An access token and a refresh token the caller made before the call:
 *  their row ids, hashes and expiries. */
export interface NewTokenPair {
  accessTokenId: string;
  accessTokenHash: string;
  accessExpiresAt: Date;
  refreshTokenId: string;
  refreshTokenHash: string;
  refreshExpiresAt: Date;
}

/** An authorization code as consuming it returns it. */
export interface ConsumedAuthorizationCode {
  codeChallenge: string;
  scopes: string[];
  grantId: string | null;
  resourcePath: string | null;
}

/** The user, grant and client a live access token resolves to. */
export interface LiveAccessToken {
  userId: string;
  email: string;
  displayName: string;
  tokenScopes: string[];
  grantId: string | null;
  grantScopes: string[];
  grantLabel: string;
  grantResourcePath: string;
  clientName: string;
}

/** What a refresh came to. Every outcome but 'rotated' wrote nothing, except
 *  'reuse_detected', whose grant deletion has committed. */
export type RefreshRotation =
  | { outcome: 'rotated'; scopes: ApiTokenScope[] }
  | { outcome: 'reuse_detected'; revokedGrantId: string }
  | {
      outcome:
        | 'unknown_token'
        | 'authorization_revoked'
        | 'no_longer_valid'
        | 'client_mismatch'
        | 'target_mismatch'
        | 'no_scope';
    };

export interface OAuthCodesModule {
  /** Stores an authorization code whose id, hash and expiry the caller chose. */
  createAuthorizationCode(params: {
    id: string;
    codeHash: string;
    userId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scopes: readonly ApiTokenScope[];
    grantId: string;
    resourcePath: ResourcePath;
    expiresAt: Date;
  }): Promise<void>;
  /** Marks the code consumed, once, while unexpired (on the database clock)
   *  and only for its client and callback, and returns it; null otherwise.
   *  The statement commits on its own: a code burns on any use. */
  consumeAuthorizationCode(params: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
  }): Promise<ConsumedAuthorizationCode | null>;
}

export interface OAuthAccessTokensModule {
  /** The token with this hash, with its user, client and grant, while it is
   *  unexpired (on the database clock) and its grant exists; null otherwise. */
  findLiveByHash(params: { tokenHash: string }): Promise<LiveAccessToken | null>;
  /** Deletes the token with this hash; the hashes deleted (none or one). */
  deleteByHash(params: { tokenHash: string }): Promise<string[]>;
}

export interface OAuthRefreshTokensModule {
  /** Revokes the presented refresh token's family, in one transaction: marks
   *  every refresh token in it revoked and deletes the access tokens issued
   *  to it. Returns the deleted access-token hashes; none for an unknown
   *  token. */
  revokeFamilyByTokenHash(params: { tokenHash: string }): Promise<string[]>;
}

export interface OAuthTokensModule {
  /** Issues `tokens` under the grant an authorization code named, in one
   *  transaction under the grant lock, with the code's scopes within the
   *  grant's current ones. Null, writing nothing, when the grant is gone or
   *  no scope is left. */
  issueForAuthorizationCode(params: {
    grantId: string;
    requestedScopes: unknown;
    familyId: string;
    tokens: NewTokenPair;
  }): Promise<{ scopes: ApiTokenScope[] } | null>;
  /**
   * Rotates the refresh token with this hash in one transaction, under the
   * grant lock and then the token's own lock, checking in this order: known,
   * grant present, not revoked, not already rotated (reuse: the grant is
   * deleted, and that deletion commits), unexpired on the app clock read at
   * that check, same client, same audience, a scope left. `audience` is the
   * audience the request named: 'any' when it named none, null when it named
   * something else.
   */
  rotateRefreshToken(params: {
    tokenHash: string;
    clientId: string;
    audience: ResourcePath | 'any' | null;
    tokens: NewTokenPair;
  }): Promise<RefreshRotation>;
}

/** Stores an access token and its rotating refresh token under `grant`. */
async function insertTokenPair(
  tx: Tx,
  {
    grant,
    scopes,
    familyId,
    tokens,
  }: { grant: OAuthGrant; scopes: ApiTokenScope[]; familyId: string; tokens: NewTokenPair },
): Promise<void> {
  await tx.insert(oauthAccessTokens).values({
    id: tokens.accessTokenId,
    tokenHash: tokens.accessTokenHash,
    userId: grant.userId,
    clientId: grant.clientId,
    scopes,
    grantId: grant.id,
    familyId,
    resourcePath: grant.resourcePath,
    expiresAt: tokens.accessExpiresAt,
  });
  await tx.insert(oauthRefreshTokens).values({
    id: tokens.refreshTokenId,
    familyId,
    tokenHash: tokens.refreshTokenHash,
    userId: grant.userId,
    clientId: grant.clientId,
    scopes,
    grantId: grant.id,
    resourcePath: grant.resourcePath,
    expiresAt: tokens.refreshExpiresAt,
  });
}

const refreshColumns = {
  id: oauthRefreshTokens.id,
  familyId: oauthRefreshTokens.familyId,
  userId: oauthRefreshTokens.userId,
  clientId: oauthRefreshTokens.clientId,
  scopes: oauthRefreshTokens.scopes,
  expiresAt: oauthRefreshTokens.expiresAt,
  rotatedAt: oauthRefreshTokens.rotatedAt,
  revokedAt: oauthRefreshTokens.revokedAt,
  grantId: oauthRefreshTokens.grantId,
};

async function findRefreshByHash(tx: Tx, { tokenHash, lock }: { tokenHash: string; lock: boolean }) {
  const query = tx.select(refreshColumns).from(oauthRefreshTokens).where(eq(oauthRefreshTokens.tokenHash, tokenHash)).limit(1);
  const [row] = lock ? await query.for('update') : await query;
  return row ?? null;
}

export function createOAuthCodesModule({ db }: DatabaseInternals): OAuthCodesModule {
  return {
    async createAuthorizationCode({ scopes, ...code }) {
      await db.insert(oauthAuthorizationCodes).values({ ...code, scopes: [...scopes] });
    },

    async consumeAuthorizationCode({ codeHash, clientId, redirectUri }) {
      const [row] = await db
        .update(oauthAuthorizationCodes)
        .set({ consumedAt: sql`now()` })
        .where(
          and(
            eq(oauthAuthorizationCodes.codeHash, codeHash),
            isNull(oauthAuthorizationCodes.consumedAt),
            gt(oauthAuthorizationCodes.expiresAt, sql`now()`),
            eq(oauthAuthorizationCodes.redirectUri, redirectUri),
            eq(oauthAuthorizationCodes.clientId, clientId),
          ),
        )
        .returning({
          codeChallenge: oauthAuthorizationCodes.codeChallenge,
          scopes: oauthAuthorizationCodes.scopes,
          grantId: oauthAuthorizationCodes.grantId,
          resourcePath: oauthAuthorizationCodes.resourcePath,
        });
      return row ?? null;
    },
  };
}

export function createOAuthAccessTokensModule({ db }: DatabaseInternals): OAuthAccessTokensModule {
  return {
    async findLiveByHash({ tokenHash }) {
      const [row] = await db
        .select({
          userId: users.id,
          email: users.email,
          displayName: users.displayName,
          tokenScopes: oauthAccessTokens.scopes,
          grantId: oauthAccessTokens.grantId,
          grantScopes: oauthGrants.scopes,
          grantLabel: oauthGrants.label,
          grantResourcePath: oauthGrants.resourcePath,
          clientName: oauthClients.clientName,
        })
        .from(oauthAccessTokens)
        .innerJoin(users, eq(users.id, oauthAccessTokens.userId))
        .innerJoin(oauthClients, eq(oauthClients.clientId, oauthAccessTokens.clientId))
        .innerJoin(oauthGrants, eq(oauthGrants.id, oauthAccessTokens.grantId))
        .where(and(eq(oauthAccessTokens.tokenHash, tokenHash), gt(oauthAccessTokens.expiresAt, sql`now()`)))
        .limit(1);
      return row ?? null;
    },

    async deleteByHash({ tokenHash }) {
      const rows = await db
        .delete(oauthAccessTokens)
        .where(eq(oauthAccessTokens.tokenHash, tokenHash))
        .returning({ tokenHash: oauthAccessTokens.tokenHash });
      return rows.map((r) => r.tokenHash);
    },
  };
}

export function createOAuthRefreshTokensModule({ db }: DatabaseInternals): OAuthRefreshTokensModule {
  return {
    async revokeFamilyByTokenHash({ tokenHash }) {
      return db.transaction(async (tx) => {
        const [presented] = await tx
          .select({ familyId: oauthRefreshTokens.familyId, grantId: oauthRefreshTokens.grantId })
          .from(oauthRefreshTokens)
          .where(eq(oauthRefreshTokens.tokenHash, tokenHash));
        if (!presented) return [];
        // Under the grant lock a rotation in flight has committed, so its new
        // refresh and access tokens are in the family when we revoke it.
        if (presented.grantId) await lockGrant(tx, presented.grantId);
        await tx
          .update(oauthRefreshTokens)
          .set({ revokedAt: sql`now()` })
          .where(and(eq(oauthRefreshTokens.familyId, presented.familyId), isNull(oauthRefreshTokens.revokedAt)));
        const deleted = await tx
          .delete(oauthAccessTokens)
          .where(eq(oauthAccessTokens.familyId, presented.familyId))
          .returning({ tokenHash: oauthAccessTokens.tokenHash });
        return deleted.map((r) => r.tokenHash);
      });
    },
  };
}

export function createOAuthTokensModule({ db }: DatabaseInternals): OAuthTokensModule {
  return {
    async issueForAuthorizationCode({ grantId, requestedScopes, familyId, tokens }) {
      return db.transaction(async (tx) => {
        const grant = await lockGrant(tx, grantId);
        if (!grant) return null;
        const scopes = scopesWithin(grant, requestedScopes);
        if (scopes.length === 0) return null;
        await insertTokenPair(tx, { grant, scopes, familyId, tokens });
        return { scopes };
      });
    },

    async rotateRefreshToken({ tokenHash, clientId, audience, tokens }) {
      // Every refusal is returned, never thrown, so the transaction commits:
      // on reuse the grant deletion stands while the client gets an error.
      return db.transaction(async (tx): Promise<RefreshRotation> => {
        const first = await findRefreshByHash(tx, { tokenHash, lock: false });
        if (!first) return { outcome: 'unknown_token' };
        // Lock the grant first, then re-read the token: every rotation, reuse
        // check and revocation of this grant runs one at a time. A token with
        // no grant has none to lock, as when its grant is gone.
        const grant = first.grantId === null ? null : await lockGrant(tx, first.grantId);
        if (!grant) return { outcome: 'authorization_revoked' };
        const row = await findRefreshByHash(tx, { tokenHash, lock: true });
        if (!row) return { outcome: 'authorization_revoked' };

        // A logged-out family stays dead without taking sibling logins with it.
        if (row.revokedAt !== null) return { outcome: 'no_longer_valid' };
        // A rotated token presented again means it was captured: revoke the grant
        // under the lock that detected it, so no concurrent refresh slips through.
        if (row.rotatedAt !== null) {
          await deleteGrant(tx, { userId: null, grantId: grant.id });
          return { outcome: 'reuse_detected', revokedGrantId: grant.id };
        }
        if (row.expiresAt.getTime() < Date.now()) return { outcome: 'no_longer_valid' };
        if (row.clientId !== clientId) return { outcome: 'client_mismatch' };
        if (audience !== 'any' && audience !== grant.resourcePath) return { outcome: 'target_mismatch' };

        const scopes = scopesWithin(grant, row.scopes);
        if (scopes.length === 0) return { outcome: 'no_scope' };
        await tx.update(oauthRefreshTokens).set({ rotatedAt: sql`now()` }).where(eq(oauthRefreshTokens.id, row.id));
        await insertTokenPair(tx, { grant, scopes, familyId: row.familyId, tokens });
        return { outcome: 'rotated', scopes };
      });
    },
  };
}
