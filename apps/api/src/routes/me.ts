import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import type { MeResponse } from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';

import { isAdmin } from '../auth/admin.ts';

export function registerMeRoute(
  app: Hono<{ Variables: AppVariables }>,
  opts: { adminEmails: string[]; db: Database },
): void {
  app.get('/api/me', async (c) => {
    const u = c.get('user');
    // Read from the row: the signed-in user object does not carry the flag, and
    // the Settings form uses it to offer no full-access option (the server
    // refuses one regardless).
    const isServiceAccount = await opts.db.users.isServiceAccount({ userId: u.id });
    const body: MeResponse = {
      id: u.id,
      email: u.email,
      displayName: u.displayName,
      isAdmin: isAdmin(u, opts.adminEmails),
      isServiceAccount,
    };
    return c.json(body, 200);
  });
}
