import type { Database } from '@primer/db';
import type { z } from 'zod';

import { v7 as uuidv7 } from 'uuid';

import type {
  ApiTokenScope,
  ApiTokenSummary,
  ConsentScope,
  CreateTokenRequest,
  CreateTokenResponse,
} from '@polygonlabs/primer-api-types';

import {
  canonicalScopes,
  expandBundles,
  FULL_ACCESS,
  isApiTokenScope,
  isConsentScope,
} from '@polygonlabs/primer-api-types';

import type { Refusal } from '../lib/validate.ts';

import { recheckAccess } from '../auth/revocation.ts';
import { parseStoredScopes } from '../auth/scopes.ts';
import { refusesFullAccess } from '../auth/serviceAccountRule.ts';
import { generateToken } from '../auth/tokens.ts';

export const MAX_ACTIVE_TOKENS_PER_USER = 25;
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

export async function listTokensForUser({
  apiTokens,
  userId,
}: {
  apiTokens: Database['apiTokens'];
  userId: string;
}): Promise<ApiTokenSummary[]> {
  const rows = await apiTokens.listTokensForUser({ userId });
  return rows.map(toSummary);
}

/**
 * The tokens of several users in one query, grouped by user id, newest first.
 * Every id in `userIds` gets an entry, empty when the user has no tokens.
 */
export async function listTokensForUsers({
  apiTokens,
  userIds,
}: {
  apiTokens: Database['apiTokens'];
  userIds: string[];
}): Promise<Map<string, ApiTokenSummary[]>> {
  const byUser = new Map<string, ApiTokenSummary[]>(userIds.map((id) => [id, []]));
  if (userIds.length === 0) return byUser;
  const rows = await apiTokens.listTokensForUsers({ userIds });
  for (const row of rows) byUser.get(row.userId)?.push(toSummary(row));
  return byUser;
}

const INVALID_NAME: Refusal = { status: 400, body: { error: 'invalid_name' } };
const SCOPES_REQUIRED: Refusal = { status: 400, body: { error: 'scopes_required' } };
const INVALID_SCOPES: Refusal = { status: 400, body: { error: 'invalid_scopes' } };
const INVALID_EXPIRY: Refusal = { status: 400, body: { error: 'invalid_expiry' } };

/** A create-token body that is not JSON is answered as a bad name. */
export const CREATE_TOKEN_MALFORMED = INVALID_NAME;

/**
 * The refusal for a create-token body that fails `CreateTokenRequest`. The
 * fields are answered in the order name, scopes, expiry, so a body with
 * several problems gets the first; a body that is not an object is a bad name.
 * A schema issue only selects which literal is sent.
 */
export function createTokenRefusal(error: z.ZodError): Refusal {
  const issueAt = (field: string) => error.issues.find((issue) => issue.path[0] === field);
  if (error.issues.some((issue) => issue.path.length === 0) || issueAt('name')) return INVALID_NAME;
  const scopes = issueAt('scopes');
  if (scopes) return scopes.code === 'custom' ? SCOPES_REQUIRED : INVALID_SCOPES;
  return INVALID_EXPIRY;
}

/** Scope names as a request gives them (bundles or fine) to canonical fine scopes. */
export function fineScopes(names: readonly (ApiTokenScope | ConsentScope)[]): ApiTokenScope[] {
  return canonicalScopes([...names.filter(isApiTokenScope), ...expandBundles(names.filter(isConsentScope))]);
}

/**
 * The scopes and expiry a valid create-token request asks for. `'full'` is
 * every scope. Whether the principal may hold them is mintTokenForUser's rule.
 * `expiresAt` absent = 90 days from now, or never where `defaultExpiry` is
 * false (a service account's key, made by an admin or by the account itself,
 * keeps no expiry unless one is given, D5); null = never.
 */
export function resolveCreateToken(
  request: CreateTokenRequest,
  opts: { defaultExpiry: boolean },
): { scopes: ApiTokenScope[]; expiresAt: Date | null } {
  const scopes = request.scopes === 'full' ? [...FULL_ACCESS] : fineScopes(request.scopes);
  let expiresAt: Date | null;
  if (request.expiresAt === undefined) {
    expiresAt = opts.defaultExpiry ? new Date(Date.now() + DEFAULT_KEY_TTL_DAYS * 86_400_000) : null;
  } else {
    expiresAt = request.expiresAt === null ? null : new Date(request.expiresAt);
  }
  return { scopes, expiresAt };
}

/**
 * Mints an API token for `userId`, limited to `scopes`, expiring at
 * `expiresAt` (null = never). Returns 'token_limit' when
 * the user is at the active-token cap, and 'full_access_refused' when the user
 * is a service account and `scopes` add up to full access (D11). The plaintext
 * token in the result is shown to the caller exactly once and never stored.
 */
export async function mintTokenForUser({
  users,
  apiTokens,
  userId,
  name,
  scopes,
  expiresAt,
}: {
  users: Database['users'];
  apiTokens: Database['apiTokens'];
  userId: string;
  name: string;
  scopes: ApiTokenScope[];
  expiresAt: Date | null;
}): Promise<CreateTokenResponse | 'token_limit' | 'full_access_refused'> {
  if (await refusesFullAccess({ users, userId, scopes })) return 'full_access_refused';

  const minted = generateToken();
  const id = uuidv7();
  const createdAt = new Date();
  const outcome = await apiTokens.mintForUser({
    id,
    userId,
    name,
    tokenHash: minted.tokenHash,
    tokenPrefix: minted.tokenPrefix,
    scopes,
    createdAt,
    expiresAt,
    maxActive: MAX_ACTIVE_TOKENS_PER_USER,
  });
  if (outcome === 'token_limit') {
    return 'token_limit';
  }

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
export async function revokeTokenForUser({
  apiTokens,
  userId,
  tokenId,
}: {
  apiTokens: Database['apiTokens'];
  userId: string;
  tokenId: string;
}): Promise<boolean> {
  const revoked = await apiTokens.revokeTokenForUser({ userId, tokenId });
  if (revoked === null) return false;
  await recheckAccess({ credentialHash: revoked.tokenHash });
  return true;
}
