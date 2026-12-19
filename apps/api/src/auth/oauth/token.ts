import type { Context, Env, Hono } from 'hono';

import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import {
  OAuthAuthorizationCodeTokenRequest,
  OAuthRefreshTokenRequest,
  OAuthTokenGrantType,
  describeScopes
} from '@polygonlabs/primer-api-types';

import type { Refusal } from '../../lib/validate.ts';
import type {GrantRow} from './grants.ts';

import { db } from '../../db/client.ts';
import { oauthAccessTokens, oauthRefreshTokens } from '../../db/schema.ts';
import { validate } from '../../lib/validate.ts';
import { recheckAccess } from '../revocation.ts';
import { parseStoredScopes } from '../scopes.ts';
import { getClient } from './clients.ts';
import { deleteGrant, getGrant  } from './grants.ts';
import { resourcePath } from './resource.ts';
import { generateAccessToken, generateRefreshToken, hashHex, verifyPkceS256 } from './tokens.ts';

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The body of an OAuth error response (RFC 6749 section 5.2). */
export interface OAuthErrorBody {
  error: string;
  error_description: string;
}

export function err(c: Context, error: string, description: string, status: number = 400) {
  return c.json({ error, error_description: description }, status as 400);
}

/** Locks the grant a code or refresh token belongs to, so
 *  rotation, reuse detection, narrowing and revocation serialize on it. */
export async function lockGrant(tx: Tx, grantId: string): Promise<GrantRow | null> {
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const locked = (await tx.execute(sql`SELECT id FROM oauth_consents WHERE id = ${grantId} FOR UPDATE`)) as unknown as unknown[];
  if (locked.length === 0) return null;
  return getGrant(grantId, tx);
}

/** What a token may do: what it was approved for, within the grant's
 *  current scopes. A refresh never widens. */
export function scopesWithin(grant: GrantRow, stored: unknown): ApiTokenScope[] {
  const asked = parseStoredScopes(stored);
  return grant.scopes.filter((s) => asked.includes(s));
}

/** Issues an access token and a rotating refresh token under `grant`, and
 *  the RFC 6749 token response body. */
export async function issueTokens(
  tx: Tx,
  input: { grant: GrantRow; scopes: ApiTokenScope[]; familyId?: string },
) {
  const access = generateAccessToken();
  const refresh = generateRefreshToken();
  const { grant } = input;
  const familyId = input.familyId ?? uuidv7();
  const now = Date.now();
  await tx.insert(oauthAccessTokens).values({
    id: uuidv7(),
    tokenHash: access.tokenHash,
    userId: grant.userId,
    clientId: grant.clientId,
    scopes: input.scopes,
    grantId: grant.id,
    familyId,
    resourcePath: grant.resourcePath,
    expiresAt: new Date(now + ACCESS_TOKEN_TTL_MS),
  });
  await tx.insert(oauthRefreshTokens).values({
    id: uuidv7(),
    familyId,
    tokenHash: refresh.tokenHash,
    userId: grant.userId,
    clientId: grant.clientId,
    scopes: input.scopes,
    grantId: grant.id,
    resourcePath: grant.resourcePath,
    expiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
  });
  return {
    access_token: access.token,
    token_type: 'bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refresh.token,
    // Whole bundles by name, and any fine scope a narrowed grant kept on its own.
    scope: (({ bundles, extra }) => [...bundles, ...extra].join(' '))(describeScopes(input.scopes)),
  };
}

/** A `resource` sent with a token request must name the grant's audience. */
export function sameAudience(issuer: string, resource: string | undefined, path: string | null): boolean {
  if (resource === undefined) return true;
  return resourcePath(issuer, resource) === (path === '/' ? '/' : '/mcp');
}

/**
 * The fields of a form-encoded body, each with its first value, as
 * `URLSearchParams.get` reads them: a repeated field keeps its first value.
 */
function formFields(form: URLSearchParams): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [name, value] of form) {
    if (!Object.hasOwn(fields, name)) fields[name] = value;
  }
  return fields;
}

// What a refused token request receives: the literals the route has always sent.
const invalidRequest = (description: string): Refusal<OAuthErrorBody> => ({
  status: 400,
  body: { error: 'invalid_request', error_description: description }
});
const AUTH_CODE_FIELDS_REQUIRED = invalidRequest('code, code_verifier, redirect_uri, client_id required');
const REFRESH_FIELDS_REQUIRED = invalidRequest('refresh_token, client_id required');

export interface TokenRouteOptions {
  issuer: string;
}

export function registerOAuthTokenRoute<E extends Env>(app: Hono<E>, opts: TokenRouteOptions): void {
  app.post('/oauth/token', async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const fields = formFields(form);
    // The description names the grant type that was sent, as it always has.
    const unsupported: Refusal<OAuthErrorBody> = {
      status: 400,
      body: { error: 'unsupported_grant_type', error_description: `grant_type=${form.get('grant_type') ?? ''}` }
    };
    const grant = await validate(c, { schema: OAuthTokenGrantType, value: fields, refusal: unsupported });
    if (!grant.ok) return grant.response;

    if (grant.data.grant_type === 'authorization_code') return handleAuthCode(c, fields, opts.issuer);
    return handleRefresh(c, fields, opts.issuer);
  });
}

async function handleAuthCode(c: Context, fields: Record<string, string>, issuer: string) {
  const parsed = await validate(c, {
    schema: OAuthAuthorizationCodeTokenRequest,
    value: fields,
    refusal: AUTH_CODE_FIELDS_REQUIRED
  });
  if (!parsed.ok) return parsed.response;
  const { code, code_verifier: codeVerifier, redirect_uri: redirectUri, client_id: clientId, resource } = parsed.data;

  const client = await getClient(clientId);
  if (!client) return err(c, 'invalid_client', 'unknown client_id');

  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const consumed = (await db.execute(sql`
    UPDATE oauth_authorization_codes
    SET consumed_at = now()
    WHERE code_hash = ${hashHex(code)}
      AND consumed_at IS NULL
      AND expires_at > now()
      AND redirect_uri = ${redirectUri}
      AND client_id = ${clientId}
    RETURNING code_challenge AS "codeChallenge",
              scopes AS "scopes", grant_id AS "grantId", resource_path AS "resourcePath"
  `)) as unknown as {
    codeChallenge: string;
    scopes: string[];
    grantId: string;
    resourcePath: string | null;
  }[];

  const row = consumed[0];
  if (!row) return err(c, 'invalid_grant', 'code invalid or already used');
  // Consumed before the checks below: a code burns on any use.
  if (!verifyPkceS256(row.codeChallenge, codeVerifier)) return err(c, 'invalid_grant', 'PKCE verification failed');
  if (!sameAudience(issuer, resource, row.resourcePath)) return err(c, 'invalid_target', 'resource differs from the authorization');

  const issued = await db.transaction(async (tx) => {
    const grant = await lockGrant(tx, row.grantId);
    if (!grant) return null;
    const scopes = scopesWithin(grant, row.scopes);
    return scopes.length === 0 ? null : issueTokens(tx, { grant, scopes });
  });
  if (!issued) return err(c, 'invalid_grant', 'authorization was revoked');
  return c.json(issued);
}

interface RefreshRow {
  id: string;
  familyId: string;
  userId: string;
  clientId: string;
  scopes: string[];
  expiresAt: Date | string;
  rotatedAt: Date | null;
  revokedAt: Date | null;
  grantId: string;
}

const refreshByHash = (tx: Tx, tokenHash: string, lock: boolean) =>
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  tx.execute(sql`
    SELECT id, family_id AS "familyId", user_id AS "userId", client_id AS "clientId",
           scopes, expires_at AS "expiresAt", rotated_at AS "rotatedAt",
           revoked_at AS "revokedAt", grant_id AS "grantId"
    FROM oauth_refresh_tokens WHERE token_hash = ${tokenHash} LIMIT 1
    ${lock ? sql`FOR UPDATE` : sql``}
  `) as unknown as Promise<RefreshRow[]>;

async function handleRefresh(c: Context, fields: Record<string, string>, issuer: string) {
  const parsed = await validate(c, { schema: OAuthRefreshTokenRequest, value: fields, refusal: REFRESH_FIELDS_REQUIRED });
  if (!parsed.ok) return parsed.response;
  const { refresh_token: refreshToken, client_id: clientId, resource } = parsed.data;
  const tokenHash = hashHex(refreshToken);

  type Outcome = { ok: Awaited<ReturnType<typeof issueTokens>> } | { error: string; description: string; reuse?: string };
  const outcome: Outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const first = (await refreshByHash(tx, tokenHash, false))[0];
    if (!first) return { error: 'invalid_grant', description: 'unknown refresh_token' };
    // Lock the grant first, then re-read the token: every rotation, reuse
    // check and revocation of this grant runs one at a time.
    const grant = await lockGrant(tx, first.grantId);
    if (!grant) return { error: 'invalid_grant', description: 'authorization was revoked' };
    const row = (await refreshByHash(tx, tokenHash, true))[0];
    if (!row) return { error: 'invalid_grant', description: 'authorization was revoked' };

    // A logged-out family stays dead without taking sibling logins with it.
    if (row.revokedAt !== null) return { error: 'invalid_grant', description: 'refresh_token no longer valid' };
    // A rotated token presented again means it was captured: revoke the grant
    // under the lock that detected it, so no concurrent refresh slips through.
    if (row.rotatedAt !== null) {
      await deleteGrant(tx, null, grant.id);
      return { error: 'invalid_grant', description: 'refresh_token reuse detected', reuse: grant.id };
    }
    if (new Date(row.expiresAt).getTime() < Date.now()) {
      return { error: 'invalid_grant', description: 'refresh_token no longer valid' };
    }
    if (row.clientId !== clientId) return { error: 'invalid_client', description: 'client_id mismatch' };
    if (!sameAudience(issuer, resource, grant.resourcePath)) {
      return { error: 'invalid_target', description: 'resource differs from the authorization' };
    }

    const scopes = scopesWithin(grant, row.scopes);
    if (scopes.length === 0) return { error: 'invalid_grant', description: 'authorization holds no scope' };
    await tx.execute(sql`UPDATE oauth_refresh_tokens SET rotated_at = now() WHERE id = ${row.id}`);
    return { ok: await issueTokens(tx, { grant, scopes, familyId: row.familyId }) };
  });

  if ('ok' in outcome) return c.json(outcome.ok);
  if (outcome.reuse) await recheckAccess({ grantId: outcome.reuse });
  return err(c, outcome.error, outcome.description);
}
