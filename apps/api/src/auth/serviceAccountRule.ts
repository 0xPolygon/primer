import type { Database } from '@primer/db';

import { isFullAccess } from '@polygonlabs/primer-api-types';

/**
 * The no-full-access rule for service accounts (D11). A principal flagged
 * `users.is_service_account` has no single key or grant that holds full access, in any form: `full`, all
 * five bundles, or fine scopes adding up to it. Every place a new credential is
 * created for a principal asks here, so the rule is found through the flag and
 * not through the route a credential was made on. People are not affected.
 */
export async function refusesFullAccess({
  users,
  userId,
  scopes,
}: {
  users: Database['users'];
  userId: string;
  scopes: readonly string[];
}): Promise<boolean> {
  if (!isFullAccess(scopes)) return false;
  return users.isServiceAccount({ userId });
}
