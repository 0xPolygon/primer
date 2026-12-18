import type { Hono, MiddlewareHandler } from 'hono';

import { eq, sql } from 'drizzle-orm';
import { validate as isUuid } from 'uuid';

import type {
  CreateServiceAccountResponse,
  ServiceAccountSummary,
  ServiceAccountsListResponse,
} from '@polygonlabs/primer-api-types';

import { CreateServiceAccountRequest, CreateTokenRequest } from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';
import type { Refusal } from '../lib/validate.ts';

import { isAdmin } from '../auth/admin.ts';
import { sessionOnly } from '../auth/sessionOnly.ts';
import { db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import { validateJsonBody } from '../lib/validate.ts';
import {
  CREATE_TOKEN_MALFORMED,
  createTokenRefusal,
  listTokensForUsers,
  mintTokenForUser,
  resolveCreateToken,
  revokeTokenForUser,
} from './tokenSummary.ts';

const INVALID_NAME: Refusal = { status: 400, body: { error: 'invalid_name' } };

export const MAX_SERVICE_ACCOUNT_NAME_LENGTH = 64;
const MAX_SLUG_LENGTH = 40;

/**
 * Every service account an admin creates has an id that starts with this. The
 * sign-in callback and provision refuse an identity-provider subject that
 * starts with it, so no identity-provider principal can have such an id.
 */
export const SERVICE_ACCOUNT_ID_PREFIX = 'service-';

/**
 * True for an admin-created service account, which cannot sign in. The two
 * halves decide different things. The id prefix decides "cannot sign in": it is
 * reserved, and the sign-in callback and provision refuse a subject that starts
 * with it, so a principal that signs in through the identity provider (flagged
 * by the claim) or that provision named never has such an id. The flag decides
 * "is a service account": a row whose flag was cleared by hand is not one, so
 * the prefix alone does not make it one.
 */
export function cannotSignIn(row: { id: string; isServiceAccount: boolean }): boolean {
  return row.isServiceAccount && row.id.startsWith(SERVICE_ACCOUNT_ID_PREFIX);
}

/**
 * Service accounts have no mailbox. `.invalid` is reserved (RFC 2606) and can
 * never deliver, and the notifiers skip service accounts anyway. The seeded
 * Claude account keeps the address it was created with.
 */
const SERVICE_ACCOUNT_EMAIL_DOMAIN = 'service-accounts.invalid';

/**
 * The id slug for a service account name: lowercase ASCII letters and digits
 * joined by single hyphens, e.g. "Glean (Search)" → "glean-search". Empty
 * when the name has no ASCII letter or digit.
 */
export function serviceAccountSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '');
}

/**
 * Validates a service account name from an untrusted request body. Returns
 * the trimmed name and its slug, or null when the name is empty, too long,
 * or has no letter or digit to build an id from.
 */
export function parseServiceAccountName(raw: unknown): { name: string; slug: string } | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length === 0 || name.length > MAX_SERVICE_ACCOUNT_NAME_LENGTH) return null;
  const slug = serviceAccountSlug(name);
  if (slug.length === 0) return null;
  return { name, slug };
}

const serviceAccountColumns = {
  id: users.id,
  name: users.displayName,
  email: users.email,
  createdAt: users.createdAt,
};

async function listServiceAccounts(): Promise<ServiceAccountSummary[]> {
  const rows = await db
    .select(serviceAccountColumns)
    .from(users)
    .where(eq(users.isServiceAccount, true))
    .orderBy(sql`lower(${users.displayName})`, users.id);
  const tokens = await listTokensForUsers(rows.map((r) => r.id));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    createdAt: r.createdAt.toISOString(),
    canMintKeys: cannotSignIn({ id: r.id, isServiceAccount: true }),
    tokens: tokens.get(r.id) ?? [],
  }));
}

async function findUser(id: string): Promise<{ id: string; isServiceAccount: boolean } | undefined> {
  const [row] = await db
    .select({ id: users.id, isServiceAccount: users.isServiceAccount })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  return row;
}

/**
 * Admin-gated management of service accounts and their API tokens.
 *
 * A service account is a non-human user (Claude, Glean, another AI tool) with
 * its own name. Tokens minted for it authenticate as that account, so every
 * action a tool takes is attributed to the tool, not to any employee or to a
 * shared identity. Non-admins get 403 on every route; 404 is reserved for
 * unknown ids. Every route is session-only: no API token can manage service
 * accounts, even one whose user is on the admin allowlist. Service tokens
 * must be minted with explicit scopes: one identity acting for many people
 * should hold only the permissions it needs.
 *
 * The routes differ in reach. Minting serves only accounts that cannot sign in
 * (cannotSignIn): a key minted here would act as that principal without its
 * session, which is wrong for a principal that signs in through the identity
 * provider and is flagged by the claim, or that provision named. Listing and
 * revoking reach every flagged principal: revoking only reduces access, and it
 * is the hand fix for a key that holds more than it should.
 */
export function registerServiceAccountRoutes(
  app: Hono<{ Variables: AppVariables }>,
  opts: { adminEmails: string[] },
): void {
  const adminOnly: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
    if (!isAdmin(c.get('user'), opts.adminEmails)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return next();
  };

  app.get('/api/service-accounts', sessionOnly, adminOnly, async (c) => {
    const body: ServiceAccountsListResponse = { serviceAccounts: await listServiceAccounts() };
    return c.json(body, 200);
  });

  app.post('/api/service-accounts', sessionOnly, adminOnly, async (c) => {
    const request = await validateJsonBody(c, {
      schema: CreateServiceAccountRequest,
      malformed: INVALID_NAME,
      invalid: INVALID_NAME,
    });
    if (!request.ok) return request.response;
    // The schema has checked the name's type and length; this adds the slug rule.
    const parsed = parseServiceAccountName(request.data.name);
    if (parsed === null) {
      return c.json({ error: 'invalid_name' }, 400);
    }

    const id = `${SERVICE_ACCOUNT_ID_PREFIX}${parsed.slug}`;
    // ON CONFLICT DO NOTHING makes the existence check and the insert one
    // atomic step, so two admins creating the same name can't race.
    const inserted = await db
      .insert(users)
      .values({
        id,
        email: `${id}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`,
        displayName: parsed.name,
        isServiceAccount: true,
      })
      .onConflictDoNothing({ target: users.id })
      .returning(serviceAccountColumns);
    const row = inserted[0];
    if (!row) {
      return c.json({ error: 'service_account_exists' }, 409);
    }

    const body: CreateServiceAccountResponse = {
      serviceAccount: {
        id: row.id,
        name: row.name,
        email: row.email,
        createdAt: row.createdAt.toISOString(),
        canMintKeys: cannotSignIn({ id: row.id, isServiceAccount: true }),
        tokens: [],
      },
    };
    return c.json(body, 201);
  });

  app.post('/api/service-accounts/:accountId/tokens', sessionOnly, adminOnly, async (c) => {
    const accountId = c.req.param('accountId');
    // A principal that can sign in answers 404 here, the same as a person or an unknown id.
    const account = await findUser(accountId);
    if (account === undefined || !cannotSignIn(account)) {
      return c.json({ error: 'not_found' }, 404);
    }
    const parsed = await validateJsonBody(c, {
      schema: CreateTokenRequest,
      malformed: CREATE_TOKEN_MALFORMED,
      invalid: createTokenRefusal,
    });
    if (!parsed.ok) return parsed.response;
    const { scopes, expiresAt } = resolveCreateToken(parsed.data, { defaultExpiry: false });

    const result = await mintTokenForUser(accountId, parsed.data.name, scopes, expiresAt);
    if (result === 'token_limit') {
      return c.json({ error: 'token_limit' }, 400);
    }
    // D11: no single key of a service account holds full access, in any form.
    if (result === 'full_access_refused') {
      return c.json({ error: 'invalid_scopes' }, 400);
    }
    // CRITICAL: do NOT log the token plaintext, token hash, or response body.
    return c.json(result, 201);
  });

  app.delete('/api/service-accounts/:accountId/tokens/:tokenId', sessionOnly, adminOnly, async (c) => {
    const accountId = c.req.param('accountId');
    // The flag check keeps this route to service accounts: a principal that is not
    // flagged answers 404. Every flagged principal is reached, including one that
    // signs in and a person flagged by mistake, because revoking only reduces access.
    if (!(await findUser(accountId))?.isServiceAccount) {
      return c.json({ error: 'not_found' }, 404);
    }
    const tokenId = c.req.param('tokenId');
    if (!isUuid(tokenId) || !(await revokeTokenForUser(accountId, tokenId))) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ ok: true }, 200);
  });
}
