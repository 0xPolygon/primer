import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { recheckAccess } from './revocation.ts';

// The identity provider ends a person's access (SCIM, routes/scim.ts; spec D14).

/**
 * Turns the person off or back on: the principal and every other principal
 * with its email (case-insensitive), so a second row for the same person (a
 * provisional SCIM row and their sign-in row, a recreated account) never
 * keeps access. Off: in one transaction, marks them disabled, deletes their
 * sessions, revokes their keys and deletes their OAuth grants (codes and
 * tokens cascade); then their open connections recheck and close. On: clears
 * the mark only; nothing revoked comes back, so the person signs in afresh.
 * False when no such principal.
 */
export async function setPrincipalActive(userId: string, active: boolean): Promise<boolean> {
  const ids = await db.transaction(async (tx) => {
    const rows = (await tx.execute(sql`
      UPDATE users SET disabled_at = ${active ? null : sql`coalesce(disabled_at, now())`}
      WHERE lower(email) = (SELECT lower(email) FROM users WHERE id = ${userId}) OR id = ${userId}
      RETURNING id
    `)) as unknown as { id: string }[];
    const ids = rows.map((r) => r.id);
    if (ids.length === 0 || active) return ids;
    const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
    await tx.execute(sql`DELETE FROM sessions WHERE user_id IN (${list})`);
    await tx.execute(sql`UPDATE api_tokens SET revoked_at = now() WHERE user_id IN (${list}) AND revoked_at IS NULL`);
    await tx.execute(sql`DELETE FROM oauth_consents WHERE user_id IN (${list})`);
    return ids;
  });
  if (!active) for (const id of ids) await recheckAccess({ userId: id });
  return ids.length > 0;
}
