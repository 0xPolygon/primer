import { desc, inArray, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope, ApiTokenSummary, CreateTokenResponse } from '@polygonlabs/primer-api-types';

import {
  canonicalScopes,
  expandBundles,
  FULL_ACCESS,
  isApiTokenScope,
  isConsentScope,
} from '@polygonlabs/primer-api-types';

import { recheckAccess } from '../auth/revocation.ts';
import { parseStoredScopes } from '../auth/scopes.ts';
import { refusesFullAccess } from '../auth/serviceAccountRule.ts';
import { generateToken } from '../auth/tokens.ts';
import { db } from '../db/client.ts';
import { apiTokens } from '../db/schema.ts';

export const MAX_ACTIVE_TOKENS_PER_USER = 25;
export const MAX_TOKEN_NAME_LENGTH = 100;
/** A new key's expiry when the request names none (D5). */
export const DEFAULT_KEY_TTL_DAYS = 90;

export interface TokenRow {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[] | null;
  createdAt: Date | string;
  lastUsedAt: Date | string | null;
  expiresAt: Date | string | null;
  revokedAt: Date | string | null;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoNullable(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

/**
 * Converts a DB row to a public ApiTokenSummary. NEVER include `token_hash`
 * or any other secret material here.
 */
export function toSummary(row: TokenRow): ApiTokenSummary {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    scopes: parseStoredScopes(row.scopes),
    createdAt: toIso(row.createdAt),
    lastUsedAt: toIsoNullable(row.lastUsedAt),
    expiresAt: toIsoNullable(row.expiresAt),
    revokedAt: toIsoNullable(row.revokedAt),
  };
}

export async function listTokensForUser(userId: string): Promise<ApiTokenSummary[]> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`
    SELECT id,
           name,
           token_prefix AS "tokenPrefix",
           scopes,
           created_at AS "createdAt",
           last_used_at AS "lastUsedAt",
           expires_at AS "expiresAt",
           revoked_at AS "revokedAt"
    FROM api_tokens
    WHERE user_id = ${userId}
    ORDER BY created_at DESC
  `)) as unknown as TokenRow[];
  return rows.map(toSummary);
}

/**
 * The tokens of several users in one query, grouped by user id, newest first.
 * Every id in `userIds` gets an entry, empty when the user has no tokens.
 */
export async function listTokensForUsers(userIds: string[]): Promise<Map<string, ApiTokenSummary[]>> {
  const byUser = new Map<string, ApiTokenSummary[]>(userIds.map((id) => [id, []]));
  if (userIds.length === 0) return byUser;
  const rows = await db
    .select({
      userId: apiTokens.userId,
      id: apiTokens.id,
      name: apiTokens.name,
      tokenPrefix: apiTokens.tokenPrefix,
      scopes: apiTokens.scopes,
      createdAt: apiTokens.createdAt,
      lastUsedAt: apiTokens.lastUsedAt,
      expiresAt: apiTokens.expiresAt,
      revokedAt: apiTokens.revokedAt,
    })
    .from(apiTokens)
    .where(inArray(apiTokens.userId, userIds))
    .orderBy(desc(apiTokens.createdAt));
  for (const row of rows) byUser.get(row.userId)?.push(toSummary(row));
  return byUser;
}

/** Trims and validates a token name from an untrusted request body. */
export function parseTokenName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (name.length === 0 || name.length > MAX_TOKEN_NAME_LENGTH) return null;
  return name;
}

export type ParsedCreateToken =
  | { ok: true; name: string; scopes: ApiTokenScope[]; expiresAt: Date | null }
  | { ok: false; error: 'invalid_name' | 'invalid_scopes' | 'scopes_required' | 'invalid_expiry' };

/**
 * Validates a create-token request body ({ name, scopes, expiresAt? }).
 * Scopes are required: bundle or fine names, or 'full'. Whether the principal
 * may hold them is mintTokenForUser's rule, not this parser's.
 * `expiresAt` absent = 90 days from now (never where `defaultExpiry` is false:
 * a service account's key, made by an admin or by the account itself, keeps no
 * expiry unless one is given, D5); null = never; a
 * string must be a future ISO time.
 */
export function parseCreateTokenBody(
  raw: unknown,
  opts: { defaultExpiry: boolean },
): ParsedCreateToken {
  const body = (raw ?? null) as { name?: unknown; scopes?: unknown; expiresAt?: unknown } | null;
  const name = parseTokenName(body?.name);
  if (name === null) return { ok: false, error: 'invalid_name' };

  const rawScopes = body?.scopes;
  let scopes: ApiTokenScope[];
  if (rawScopes === undefined) {
    return { ok: false, error: 'scopes_required' };
  } else if (rawScopes === 'full') {
    scopes = [...FULL_ACCESS];
  } else if (Array.isArray(rawScopes) && rawScopes.length > 0) {
    if (!rawScopes.every((s) => isApiTokenScope(s) || isConsentScope(s))) {
      return { ok: false, error: 'invalid_scopes' };
    }
    scopes = canonicalScopes([
      ...rawScopes.filter(isApiTokenScope),
      ...expandBundles(rawScopes.filter(isConsentScope)),
    ]);
  } else {
    return { ok: false, error: 'invalid_scopes' };
  }

  let expiresAt: Date | null;
  const rawExpiry = body?.expiresAt;
  if (rawExpiry === undefined) {
    expiresAt = opts.defaultExpiry ? new Date(Date.now() + DEFAULT_KEY_TTL_DAYS * 86_400_000) : null;
  } else if (rawExpiry === null) {
    expiresAt = null;
  } else if (typeof rawExpiry === 'string' && !Number.isNaN(Date.parse(rawExpiry)) && Date.parse(rawExpiry) > Date.now()) {
    expiresAt = new Date(rawExpiry);
  } else {
    return { ok: false, error: 'invalid_expiry' };
  }
  return { ok: true, name, scopes, expiresAt };
}

/**
 * Mints an API token for `userId`, limited to `scopes`, expiring at
 * `expiresAt` (null = never). Returns 'token_limit' when
 * the user is at the active-token cap, and 'full_access_refused' when the user
 * is a service account and `scopes` add up to full access (D11). The plaintext
 * token in the result is shown to the caller exactly once and never stored.
 */
export async function mintTokenForUser(
  userId: string,
  name: string,
  scopes: ApiTokenScope[],
  expiresAt: Date | null,
): Promise<CreateTokenResponse | 'token_limit' | 'full_access_refused'> {
  if (await refusesFullAccess(userId, scopes)) return 'full_access_refused';
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const countRows = (await db.execute(sql`
    SELECT count(*)::int AS count
    FROM api_tokens
    WHERE user_id = ${userId} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
  `)) as unknown as { count: number }[];
  if ((countRows[0]?.count ?? 0) >= MAX_ACTIVE_TOKENS_PER_USER) {
    return 'token_limit';
  }

  const minted = generateToken();
  const id = uuidv7();
  const createdAt = new Date();
  await db.insert(apiTokens).values({
    id,
    userId,
    name,
    tokenHash: minted.tokenHash,
    tokenPrefix: minted.tokenPrefix,
    scopes,
    createdAt,
    expiresAt,
  });

  // CRITICAL: do NOT log the token plaintext, token hash, or response body.
  return {
    token: minted.token,
    summary: toSummary({
      id,
      name,
      tokenPrefix: minted.tokenPrefix,
      scopes,
      createdAt,
      lastUsedAt: null,
      expiresAt,
      revokedAt: null,
    }),
  };
}

/**
 * Revokes a token owned by `userId`. Returns false when no such token exists
 * for that user (callers respond 404 — don't distinguish "not yours" from
 * "doesn't exist"). Idempotent: revoking an already-revoked token succeeds.
 */
export async function revokeTokenForUser(userId: string, id: string): Promise<boolean> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`
    SELECT id, token_hash AS "tokenHash" FROM api_tokens
    WHERE id = ${id} AND user_id = ${userId}
    LIMIT 1
  `)) as unknown as { id: string; tokenHash: string }[];
  if (rows.length === 0) return false;

  await db.execute(sql`
    UPDATE api_tokens
    SET revoked_at = now()
    WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
  `);
  await recheckAccess({ credentialHash: rows[0].tokenHash });
  return true;
}
