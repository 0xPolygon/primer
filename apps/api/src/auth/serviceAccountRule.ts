import { eq } from 'drizzle-orm';

import { isFullAccess } from '@polygonlabs/primer-api-types';

import { db } from '../db/client.ts';
import { users } from '../db/schema.ts';

/** True when `userId` is flagged `users.is_service_account`. */
export async function isFlaggedServiceAccount(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ isServiceAccount: users.isServiceAccount })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.isServiceAccount === true;
}

/**
 * The no-full-access rule for service accounts (D11). A principal flagged
 * `users.is_service_account` has no single key or grant that holds full access, in any form: `full`, all
 * five bundles, or fine scopes adding up to it. Every place a new credential is
 * created for a principal asks here, so the rule is found through the flag and
 * not through the route a credential was made on. People are not affected.
 *
 * `exec` lets a caller already inside a transaction read through it.
 */
export async function refusesFullAccess(
  userId: string,
  scopes: readonly string[],
  exec: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  if (!isFullAccess(scopes)) return false;
  const [row] = await exec
    .select({ isServiceAccount: users.isServiceAccount })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.isServiceAccount === true;
}
