import { and, eq, gt, sql } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { sessions, users } from './schema.ts';

export interface SessionLookup {
  user: { id: string; email: string; displayName: string };
  session: { id: string; expiresAt: Date };
}

export interface SessionsModule {
  /** Stores a session whose id and expiry the caller chose. */
  createSession(params: { id: string; userId: string; expiresAt: Date; userAgent: string | null }): Promise<void>;
  /** The session and its user while the session is live (expiry after the
   *  database's now()); null otherwise. */
  lookupSession(params: { sessionId: string }): Promise<SessionLookup | null>;
  deleteSession(params: { sessionId: string }): Promise<void>;
  /** Marks the session seen now and, when it expires within `thresholdSecs`,
   *  moves its expiry to `ttlSecs` from now, both on the database clock.
   *  Returns the expiry afterwards; null when no session has the id. */
  refreshSessionIfStale(params: { sessionId: string; thresholdSecs: number; ttlSecs: number }): Promise<Date | null>;
}

export function createSessionsModule({ db }: DatabaseInternals): SessionsModule {
  return {
    async createSession({ id, userId, expiresAt, userAgent }) {
      await db.insert(sessions).values({ id, userId, expiresAt, userAgent });
    },

    async lookupSession({ sessionId }) {
      const [row] = await db
        .select({
          sessionId: sessions.id,
          expiresAt: sessions.expiresAt,
          userId: users.id,
          email: users.email,
          displayName: users.displayName,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(and(eq(sessions.id, sessionId), gt(sessions.expiresAt, sql`now()`)))
        .limit(1);
      if (!row) return null;
      return {
        user: { id: row.userId, email: row.email, displayName: row.displayName },
        session: { id: row.sessionId, expiresAt: row.expiresAt },
      };
    },

    async deleteSession({ sessionId }) {
      await db.delete(sessions).where(eq(sessions.id, sessionId));
    },

    async refreshSessionIfStale({ sessionId, thresholdSecs, ttlSecs }) {
      const [row] = await db
        .update(sessions)
        .set({
          lastSeenAt: sql`now()`,
          expiresAt: sql`CASE
            WHEN ${sessions.expiresAt} < now() + make_interval(secs => ${thresholdSecs})
            THEN now() + make_interval(secs => ${ttlSecs})
            ELSE ${sessions.expiresAt}
          END`,
        })
        .where(eq(sessions.id, sessionId))
        .returning({ expiresAt: sessions.expiresAt });
      return row ? row.expiresAt : null;
    },
  };
}
