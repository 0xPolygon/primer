import { createHash } from 'node:crypto';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { liveConnections } from '../db/schema.ts';

// y/hub rechecks sockets per document, never per user or token. To close a
// signed-out user's or a revoked token's open sockets, Primer remembers which
// documents each credential asked y/hub about (the auth plugin asks on every
// connect), and rechecks those documents when the credential, or the OAuth
// grant it belongs to, goes away.

/** sha-256 hex of a bearer token: how tokens are stored, and the key a revocation finds sockets by. */
export const hashBearer = (token: string): string => createHash('sha256').update(token.trim(), 'utf8').digest('hex');

/** Records that `userId` (with this bearer credential, '' for a session; and
 *  its OAuth grant, if any) has a socket on the document. */
export async function noteLiveConnection(
  userId: string,
  documentId: string,
  credentialHash: string,
  grantId: string | null,
): Promise<void> {
  await db
    .insert(liveConnections)
    .values({ userId, documentId, credentialHash, grantId })
    .onConflictDoUpdate({
      target: [liveConnections.userId, liveConnections.documentId, liveConnections.credentialHash],
      set: { lastSeenAt: sql`now()`, grantId },
    });
}

/** The documents `match` (a user, one bearer credential's sha-256, or an OAuth grant) may have open sockets on. */
export async function liveDocumentsOf(
  match: { userId: string } | { credentialHash: string } | { grantId: string },
): Promise<string[]> {
  const where: SQL =
    'userId' in match
      ? eq(liveConnections.userId, match.userId)
      : 'grantId' in match
        ? eq(liveConnections.grantId, match.grantId)
        : eq(liveConnections.credentialHash, match.credentialHash);
  const rows = await db.selectDistinct({ documentId: liveConnections.documentId }).from(liveConnections).where(where);
  return rows.map((r) => r.documentId);
}

/** A revoked bearer credential or grant can never open a socket again: forget it, so repeating its revocation rechecks nothing. */
export async function forgetCredential(match: { credentialHash: string } | { grantId: string }): Promise<void> {
  await db
    .delete(liveConnections)
    .where('grantId' in match ? eq(liveConnections.grantId, match.grantId) : eq(liveConnections.credentialHash, match.credentialHash));
}
