import type { Database } from '@primer/db';
import type { Context, Env, Hono } from 'hono';

import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import {
  OAuthAuthorizationCodeTokenRequest,
  OAuthRefreshTokenRequest,
  OAuthTokenGrantType,
  describeScopes
} from '@polygonlabs/primer-api-types';

import type { Refusal } from '../../lib/validate.ts';

import { validate } from '../../lib/validate.ts';
import { recheckAccess } from '../revocation.ts';
import { resourcePath } from './resource.ts';
import { generateAccessToken, generateRefreshToken, hashHex, verifyPkceS256 } from './tokens.ts';

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The body of an OAuth error response (RFC 6749 section 5.2). */
export interface OAuthErrorBody {
  error: string;
  error_description: string;
}

export function err(c: Context, error: string, description: string, status: number = 400) {
  return c.json({ error, error_description: description }, status as 400);
}

/** An access token and a rotating refresh token, made before the call that
 *  stores them, with expiries counted from `now` (the app clock). */
function newTokens(now: number) {
  const access = generateAccessToken();
  const refresh = generateRefreshToken();
  return {
    access,
    refresh,
    rows: {
      accessTokenId: uuidv7(),
      accessTokenHash: access.tokenHash,
      accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_MS),
      refreshTokenId: uuidv7(),
      refreshTokenHash: refresh.tokenHash,
      refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
    },
  };
}

/** The RFC 6749 token response body for tokens issued with `scopes`. */
function tokenResponse(tokens: ReturnType<typeof newTokens>, scopes: ApiTokenScope[]) {
  return {
    access_token: tokens.access.token,
    token_type: 'bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: tokens.refresh.token,
    // Whole bundles by name, and any fine scope a narrowed grant kept on its own.
    scope: (({ bundles, extra }) => [...bundles, ...extra].join(' '))(describeScopes(scopes)),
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
  db: Database;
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

    if (grant.data.grant_type === 'authorization_code') return handleAuthCode(c, fields, opts);
    return handleRefresh(c, fields, opts);
  });
}

async function handleAuthCode(c: Context, fields: Record<string, string>, { issuer, db }: TokenRouteOptions) {
  const parsed = await validate(c, {
    schema: OAuthAuthorizationCodeTokenRequest,
    value: fields,
    refusal: AUTH_CODE_FIELDS_REQUIRED
  });
  if (!parsed.ok) return parsed.response;
  const { code, code_verifier: codeVerifier, redirect_uri: redirectUri, client_id: clientId, resource } = parsed.data;

  const client = await db.oauth.clients.getClient({ clientId });
  if (!client) return err(c, 'invalid_client', 'unknown client_id');

  const row = await db.oauth.codes.consumeAuthorizationCode({ codeHash: hashHex(code), clientId, redirectUri });
  if (!row) return err(c, 'invalid_grant', 'code invalid or already used');
  // Consumed before the checks below: a code burns on any use.
  if (!verifyPkceS256(row.codeChallenge, codeVerifier)) return err(c, 'invalid_grant', 'PKCE verification failed');
  if (!sameAudience(issuer, resource, row.resourcePath)) return err(c, 'invalid_target', 'resource differs from the authorization');

  // A code with no grant has none to lock, as when its grant is gone.
  if (row.grantId === null) return err(c, 'invalid_grant', 'authorization was revoked');

  const tokens = newTokens(Date.now());
  const issued = await db.oauth.tokens.issueForAuthorizationCode({
    grantId: row.grantId,
    requestedScopes: row.scopes,
    familyId: uuidv7(),
    tokens: tokens.rows,
  });
  if (!issued) return err(c, 'invalid_grant', 'authorization was revoked');
  return c.json(tokenResponse(tokens, issued.scopes));
}

/** The error and description each refused refresh gets. */
const REFRESH_REFUSALS = {
  unknown_token: ['invalid_grant', 'unknown refresh_token'],
  authorization_revoked: ['invalid_grant', 'authorization was revoked'],
  no_longer_valid: ['invalid_grant', 'refresh_token no longer valid'],
  client_mismatch: ['invalid_client', 'client_id mismatch'],
  target_mismatch: ['invalid_target', 'resource differs from the authorization'],
  no_scope: ['invalid_grant', 'authorization holds no scope'],
} as const;

async function handleRefresh(c: Context, fields: Record<string, string>, { issuer, db }: TokenRouteOptions) {
  const parsed = await validate(c, { schema: OAuthRefreshTokenRequest, value: fields, refusal: REFRESH_FIELDS_REQUIRED });
  if (!parsed.ok) return parsed.response;
  const { refresh_token: refreshToken, client_id: clientId, resource } = parsed.data;
  const tokenHash = hashHex(refreshToken);

  const now = Date.now();
  const tokens = newTokens(now);
  const outcome = await db.oauth.tokens.rotateRefreshToken({
    tokenHash,
    clientId,
    // A `resource` sent with the request must name the grant's audience.
    audience: resource === undefined ? 'any' : resourcePath(issuer, resource),
    now: new Date(now),
    tokens: tokens.rows,
  });

  if (outcome.outcome === 'rotated') return c.json(tokenResponse(tokens, outcome.scopes));
  if (outcome.outcome === 'reuse_detected') {
    await recheckAccess({ grantId: outcome.revokedGrantId });
    return err(c, 'invalid_grant', 'refresh_token reuse detected');
  }
  const [error, description] = REFRESH_REFUSALS[outcome.outcome];
  return err(c, error, description);
}
