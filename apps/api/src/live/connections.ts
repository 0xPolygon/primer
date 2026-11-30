import { createHash } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { liveConnections } from '../db/schema.ts';

// y/hub rechecks sockets per document, never per user or token. To close a
// signed-out user's or a revoked token's open sockets, Primer remembers which
// documents each credential asked y/hub about (the auth plugin asks on every
// connect), and rechecks those documents when the credential goes away.

/** At most this many documents are rechecked for one revocation (the most recent). */
const MAX_DOCS_PER_REVOCATION = 200;

/** sha-256 hex of a bearer token: how tokens are stored, and the key a revocation finds sockets by. */
export const hashBearer = (token: string): string => createHash('sha256').update(token.trim(), 'utf8').digest('hex');

/** Records that `userId` (with this bearer credential, '' for a cookie or proxy session) has a socket on the document. */
export async function noteLiveConnection(userId: string, documentId: string, credentialHash: string): Promise<void> {
  await db
    .insert(liveConnections)
    .values({ userId, documentId, credentialHash })
    .onConflictDoUpdate({
      target: [liveConnections.userId, liveConnections.documentId, liveConnections.credentialHash],
      set: { lastSeenAt: sql`now()` },
    });
}

/** The documents `match` (a user, or one bearer credential's sha-256) may have open sockets on. */
export async function liveDocumentsOf(match: { userId: string } | { credentialHash: string }): Promise<string[]> {
  const where = 'userId' in match ? eq(liveConnections.userId, match.userId) : eq(liveConnections.credentialHash, match.credentialHash);
  const rows = await db
    .selectDistinct({ documentId: liveConnections.documentId, lastSeenAt: liveConnections.lastSeenAt })
    .from(liveConnections)
    .where(where)
    .orderBy(desc(liveConnections.lastSeenAt))
    .limit(MAX_DOCS_PER_REVOCATION);
  return [...new Set(rows.map((r) => r.documentId))];
}
