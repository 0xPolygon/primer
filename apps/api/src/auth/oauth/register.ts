import type { Database } from '@primer/db';
import type { Env, Hono } from 'hono';

import { OAuthClientRegistrationRequest } from '@polygonlabs/primer-api-types';

import type { Refusal } from '../../lib/validate.ts';
import type { OAuthErrorBody } from './token.ts';

import { sanitizeLabel } from '../../lib/actors.ts';
import { validateJsonBody } from '../../lib/validate.ts';
import { createClient, isRedirectUriAllowed } from './clients.ts';

const ALLOWED_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);
const MAX_REDIRECT_URIS = 10;

// What a refused registration receives: the literals the route has always sent.
const MALFORMED: Refusal<OAuthErrorBody> = {
  status: 400,
  body: { error: 'invalid_client_metadata', error_description: 'body must be JSON' }
};
// A body that is not a JSON object has no name and no callbacks, so it gets
// the same answer as one that omits them.
const METADATA_REQUIRED: Refusal<OAuthErrorBody> = {
  status: 400,
  body: { error: 'invalid_client_metadata', error_description: `client_name and 1 to ${MAX_REDIRECT_URIS} redirect_uris required` }
};

/** Client registration (RFC 7591) for allow-listed callbacks: public clients, auth code + PKCE only. */

export function registerOAuthRegistrationRoute<E extends Env>(app: Hono<E>, opts: { db: Database }): void {
  app.post('/oauth/register', async (c) => {
    const parsed = await validateJsonBody(c, {
      schema: OAuthClientRegistrationRequest,
      malformed: MALFORMED,
      invalid: METADATA_REQUIRED
    });
    if (!parsed.ok) return parsed.response;
    const { client_name, redirect_uris: redirectUris, grant_types: grantTypes } = parsed.data;
    const clientName = sanitizeLabel(client_name);

    if (clientName.length === 0 || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
      return c.json(METADATA_REQUIRED.body, METADATA_REQUIRED.status);
    }
    for (const uri of redirectUris) {
      if (!isRedirectUriAllowed(uri)) {
        return c.json({ error: 'invalid_redirect_uri', error_description: `redirect_uri not allowed: ${uri}` }, 400);
      }
    }
    for (const gt of grantTypes) {
      if (!ALLOWED_GRANT_TYPES.has(gt)) {
        return c.json({ error: 'invalid_client_metadata', error_description: `grant_type not supported: ${gt}` }, 400);
      }
    }

    const client = await createClient({ clients: opts.db.oauth.clients, clientName, redirectUris, grantTypes });

    const createdAtTime = typeof client.createdAt === 'string'
      ? new Date(client.createdAt).getTime()
      : client.createdAt.getTime();

    return c.json(
      {
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
        client_id_issued_at: Math.floor(createdAtTime / 1000),
      },
      201,
    );
  });
}
