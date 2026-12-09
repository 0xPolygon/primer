import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { recheckAccess } from './revocation.ts';

// The identity provider ends a person's access (SCIM, routes/scim.ts; spec D14).

/**
 * Turns the principal off or back on. Off: in one transaction, marks it
 * disabled, deletes its sessions, revokes its keys and deletes its OAuth
 * grants (their codes and tokens cascade); then its open connections recheck
 * and close. On: clears the mark only; nothing revoked comes back, so the
 * person signs in afresh. False when no such principal.
 */
export async function setPrincipalActive(userId: string, active: boolean): Promise<boolean> {
  if (active) {
    const rows = (await db.execute(sql`
      UPDATE users SET disabled_at = NULL WHERE id = ${userId} RETURNING id
    `)) as unknown as unknown[];
    return rows.length > 0;
  }
  const found = await db.transaction(async (tx) => {
    const rows = (await tx.execute(sql`
      UPDATE users SET disabled_at = coalesce(disabled_at, now()) WHERE id = ${userId} RETURNING id
    `)) as unknown as unknown[];
    if (rows.length === 0) return false;
    await tx.execute(sql`DELETE FROM sessions WHERE user_id = ${userId}`);
    await tx.execute(sql`UPDATE api_tokens SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL`);
    await tx.execute(sql`DELETE FROM oauth_consents WHERE user_id = ${userId}`);
    return true;
  });
  if (found) await recheckAccess({ userId });
  return found;
}
