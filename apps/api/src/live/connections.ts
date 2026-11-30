import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import type { PresentActor } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { liveConnections, users } from '../db/schema.ts';
import { actorName } from '../lib/actors.ts';

// y/hub rechecks sockets per document, never per user or token. To close a
// signed-out user's or a revoked token's open sockets, Primer remembers which
// documents each credential asked y/hub about (the auth plugin asks on every
// connect), and rechecks those documents when the credential goes away.
//
// The same rows say who is in a document now: an open editor refreshes its
// row every PRESENCE_HEARTBEAT_MS, and an agent's every read or write through
// the live tools refreshes its own (live/access.ts). Rows are in Postgres, so
// every replica sees the same answer.

/** How often an open live document says its viewer is still there. */
export const PRESENCE_HEARTBEAT_MS = 30_000;
/** Seen this recently: in the document now (three missed heartbeats and they are gone). */
const PRESENT_WINDOW = sql`now() - interval '90 seconds'`;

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
  const rows = await db.selectDistinct({ documentId: liveConnections.documentId }).from(liveConnections).where(where);
  return rows.map((r) => r.documentId);
}

/** A revoked bearer credential can never open a socket again: forget it, so repeating its revocation rechecks nothing. */
export async function forgetCredential(credentialHash: string): Promise<void> {
  await db.delete(liveConnections).where(eq(liveConnections.credentialHash, credentialHash));
}

/**
 * Who is in each of `documentIds` now, apart from `exceptUserId`: people with
 * it open and agents working on it, one entry each.
 */
export async function presentOn(documentIds: string[], exceptUserId: string): Promise<Map<string, PresentActor[]>> {
  const out = new Map<string, PresentActor[]>();
  if (documentIds.length === 0) return out;
  const rows = await db
    .selectDistinct({ documentId: liveConnections.documentId, id: users.id, name: actorName, kind: users.kind })
    .from(liveConnections)
    .innerJoin(users, eq(users.id, liveConnections.userId))
    .where(and(inArray(liveConnections.documentId, documentIds), gt(liveConnections.lastSeenAt, PRESENT_WINDOW), ne(users.id, exceptUserId)));
  for (const r of rows) {
    const list = out.get(r.documentId) ?? [];
    list.push({ id: r.id, name: r.name, kind: r.kind });
    out.set(r.documentId, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
