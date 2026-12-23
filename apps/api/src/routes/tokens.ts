import type { Hono } from 'hono';

import type { ApiTokensListResponse } from '@polygonlabs/primer-api-types';

import { CreateTokenRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';

import { sessionOnly } from '../auth/sessionOnly.ts';
import { validateJsonBody } from '../lib/validate.ts';
import {
  CREATE_TOKEN_MALFORMED,
  createTokenRefusal,
  listTokensForUser,
  mintTokenForUser,
  resolveCreateToken,
  revokeTokenForUser,
} from './tokenSummary.ts';

export function registerTokenRoutes(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.get('/api/tokens', async (c) => {
    const user = c.get('user');
    const body: ApiTokensListResponse = { tokens: await listTokensForUser({ apiTokens: deps.db.apiTokens, userId: user.id }) };
    return c.json(body, 200);
  });

  // Minting and listing are session-only: a bearer must not be able to mint a
  // sibling credential and read its plaintext back. A bearer may revoke only
  // itself (the local MCP server's logout).
  app.post('/api/tokens', sessionOnly, async (c) => {
    const user = c.get('user');
    const parsed = await validateJsonBody(c, {
      schema: CreateTokenRequest,
      malformed: CREATE_TOKEN_MALFORMED,
      invalid: createTokenRefusal,
    });
    if (!parsed.ok) return parsed.response;
    // A person's key defaults to 90 days. A service account's own key has no expiry
    // unless one is given, like a key an admin makes for one (D5, D11).
    const { scopes, expiresAt } = resolveCreateToken(parsed.data, {
      defaultExpiry: !(await deps.db.users.isServiceAccount({ userId: user.id })),
    });

    const result = await mintTokenForUser({
      users: deps.db.users,
      apiTokens: deps.db.apiTokens,
      userId: user.id,
      name: parsed.data.name,
      scopes,
      expiresAt,
    });
    if (result === 'token_limit') {
      return c.json({ error: 'token_limit' }, 400);
    }
    if (result === 'full_access_refused') {
      return c.json({ error: 'invalid_scopes' }, 400);
    }
    // CRITICAL: do NOT log the token plaintext, token hash, or response body.
    return c.json(result, 201);
  });

  app.delete('/api/tokens/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    // A bearer may revoke only itself (logout); answer as if others don't exist.
    const auth = c.get('authorization');
    if (auth && !(auth.kind === 'api_key' && auth.id === id)) {
      return c.json({ error: 'not_found' }, 404);
    }
    const found = await revokeTokenForUser({ apiTokens: deps.db.apiTokens, userId: user.id, tokenId: id });
    if (!found) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.json({ ok: true }, 200);
  });
}
