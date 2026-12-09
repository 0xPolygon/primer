import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import type { PresentActor, Provenance } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { liveConnections, users } from '../db/schema.ts';
import { viaDTO } from '../lib/provenance.ts';

// y/hub rechecks sockets per document, never per user or token. To close a
// signed-out user's or a revoked token's open sockets, Primer remembers which
// documents each credential asked y/hub about (the auth plugin asks on every
// connect), and rechecks those documents when the credential, or the OAuth
// grant it belongs to, goes away.
//
// The same rows say who is in a document now: an open editor refreshes its
// row every PRESENCE_HEARTBEAT_MS, and an authorization's every read or write
// through the live tools refreshes its own (live/access.ts). Rows are in
// Postgres, so every replica sees the same answer.

/** How often an open live document says its viewer is still there. */
export const PRESENCE_HEARTBEAT_MS = 30_000;
/** Seen this recently: in the document now (three missed heartbeats and they are gone). */
const PRESENT_WINDOW = sql`now() - interval '90 seconds'`;

/** sha-256 hex of a bearer token: how tokens are stored, and the key a revocation finds sockets by. */
export const hashBearer = (token: string): string => createHash('sha256').update(token.trim(), 'utf8').digest('hex');

/** Records that `userId` (with this bearer credential, '' for a session; and
 *  its OAuth grant, if any) is in the document. `via` is the authorization's
 *  provenance, null for a person's own browser. */
export async function noteLiveConnection(
  userId: string,
  documentId: string,
  credentialHash: string,
  grantId: string | null,
  via: Provenance | null,
): Promise<void> {
  await db
    .insert(liveConnections)
    .values({ userId, documentId, credentialHash, grantId, via })
    .onConflictDoUpdate({
      target: [liveConnections.userId, liveConnections.documentId, liveConnections.credentialHash],
      set: { lastSeenAt: sql`now()`, grantId, via },
    });
}

/** Presence key of an authorization (one per acting agent label on it):
 *  stored as the row's credential, so it never matches a bearer's hash. */
export function presenceKey(via: Provenance): string {
  const auth = via.authId ?? `${via.kind}:${via.principal}`;
  return via.agent ? `auth:${auth}:${via.agent.id}` : `auth:${auth}`;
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

/**
 * Who is in each of `documentIds` now: people with it open (the viewer
 * excluded) and authorizations working on it (the viewer's own included), one
 * entry each.
 */
export async function presentOn(documentIds: string[], viewerId: string): Promise<Map<string, PresentActor[]>> {
  const out = new Map<string, PresentActor[]>();
  if (documentIds.length === 0) return out;
  const rows = await db
    .select({ documentId: liveConnections.documentId, userId: users.id, displayName: users.displayName, via: liveConnections.via })
    .from(liveConnections)
    .innerJoin(users, eq(users.id, liveConnections.userId))
    .where(
      and(
        inArray(liveConnections.documentId, documentIds),
        gt(liveConnections.lastSeenAt, PRESENT_WINDOW),
        sql`NOT (${liveConnections.userId} = ${viewerId} AND ${liveConnections.via} IS NULL)`,
      ),
    );
  const seen = new Set<string>();
  for (const r of rows) {
    const id = r.via ? presenceKey(r.via) : r.userId;
    if (seen.has(`${r.documentId} ${id}`)) continue;
    seen.add(`${r.documentId} ${id}`);
    const list = out.get(r.documentId) ?? [];
    list.push({ id, name: r.displayName, via: viaDTO(r.via) });
    out.set(r.documentId, list);
  }
  const agentOf = (a: PresentActor) => a.via?.agent?.label ?? a.via?.label ?? '';
  for (const list of out.values()) list.sort((a, b) => a.name.localeCompare(b.name) || agentOf(a).localeCompare(agentOf(b)));
  return out;
}
