import type { Hono } from 'hono';

import { eq } from 'drizzle-orm';

import type { MeResponse } from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';

import { isAdmin } from '../auth/admin.ts';
import { db } from '../db/client.ts';
import { users } from '../db/schema.ts';

export function registerMeRoute(
  app: Hono<{ Variables: AppVariables }>,
  opts: { adminEmails: string[] },
): void {
  app.get('/api/me', async (c) => {
    const u = c.get('user');
    // Read from the row: the signed-in user object does not carry the flag, and
    // the Settings form uses it to offer no full-access option (the server
    // refuses one regardless).
    const [row] = await db.select({ isServiceAccount: users.isServiceAccount }).from(users).where(eq(users.id, u.id)).limit(1);
    const body: MeResponse = {
      id: u.id,
      email: u.email,
      displayName: u.displayName,
      isAdmin: isAdmin(u, opts.adminEmails),
      isServiceAccount: row?.isServiceAccount === true,
    };
    return c.json(body, 200);
  });
}
