import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import type { DatabaseInternals } from '../internal.ts';

import { oauthConsentRequests } from '../schema.ts';

/** A pending consent as consuming it returns it. */
export interface OAuthConsentRequest {
  id: string;
  userId: string;
  clientId: string;
  redirectUri: string | null;
  codeChallenge: string | null;
  state: string | null;
  requested: string[];
  resourcePath: string;
  confirmedAt: Date | null;
}

export interface OAuthConsentRequestsModule {
  /** Stores a pending consent bound to a browser session; the caller chose
   *  its id, CSRF hash and expiry. */
  createConsentRequest(params: {
    id: string;
    csrfHash: string;
    sessionId: string;
    userId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
    requested: string[];
    resourcePath: string;
    expiresAt: Date;
  }): Promise<void>;
  /** Consumes the pending consent with this CSRF hash in this session, once,
   *  while unexpired (on the database clock); null when there is none. */
  consumeConsentRequest(params: { csrfHash: string; sessionId: string }): Promise<OAuthConsentRequest | null>;
  /** Marks the pending consent confirmed, once, same session, unexpired and
   *  not yet consumed; null when there is none. */
  confirmConsentRequest(params: {
    csrfHash: string;
    sessionId: string;
  }): Promise<{ clientId: string; redirectUri: string | null } | null>;
}

export function createOAuthConsentRequestsModule({ db }: DatabaseInternals): OAuthConsentRequestsModule {
  return {
    async createConsentRequest(params) {
      await db.insert(oauthConsentRequests).values(params);
    },

    async consumeConsentRequest({ csrfHash, sessionId }) {
      const [row] = await db
        .update(oauthConsentRequests)
        .set({ consumedAt: sql`now()` })
        .where(
          and(
            eq(oauthConsentRequests.csrfHash, csrfHash),
            eq(oauthConsentRequests.sessionId, sessionId),
            isNull(oauthConsentRequests.consumedAt),
            gt(oauthConsentRequests.expiresAt, sql`now()`),
          ),
        )
        .returning({
          id: oauthConsentRequests.id,
          userId: oauthConsentRequests.userId,
          clientId: oauthConsentRequests.clientId,
          redirectUri: oauthConsentRequests.redirectUri,
          codeChallenge: oauthConsentRequests.codeChallenge,
          state: oauthConsentRequests.state,
          requested: oauthConsentRequests.requested,
          resourcePath: oauthConsentRequests.resourcePath,
          confirmedAt: oauthConsentRequests.confirmedAt,
        });
      return row ?? null;
    },

    async confirmConsentRequest({ csrfHash, sessionId }) {
      const [row] = await db
        .update(oauthConsentRequests)
        .set({ confirmedAt: sql`now()` })
        .where(
          and(
            eq(oauthConsentRequests.csrfHash, csrfHash),
            eq(oauthConsentRequests.sessionId, sessionId),
            isNull(oauthConsentRequests.confirmedAt),
            isNull(oauthConsentRequests.consumedAt),
            gt(oauthConsentRequests.expiresAt, sql`now()`),
          ),
        )
        .returning({ clientId: oauthConsentRequests.clientId, redirectUri: oauthConsentRequests.redirectUri });
      return row ?? null;
    },
  };
}
