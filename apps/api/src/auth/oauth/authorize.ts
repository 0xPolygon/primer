import type { Database } from '@primer/db';
import type { Context, Env, Hono } from 'hono';

import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import { expandBundles } from '@polygonlabs/primer-api-types';

import type {ResourcePath} from './grants.ts';

import { refusesFullAccess } from '../serviceAccountRule.ts';
import { isRedirectUriAllowed, redirectMatches, verifiedName } from './clients.ts';
import {
  approvedBundles,
  approvedLabel,
  confirmConsentRequest,
  consentSession,
  consumeConsentRequest,
  createConsentRequest,
  errorPage,
  renderClientStep,
  renderConsent,
  requestedBundles,
} from './consentPage.ts';
import { createGrant, findCoveringGrant  } from './grants.ts';
import { resourcePath } from './resource.ts';
import { generateAuthCode } from './tokens.ts';

const CODE_TTL_MS = 5 * 60 * 1000;

function errorRedirect(c: Context, redirectUri: string, error: string, description: string, state: string) {
  const u = new URL(redirectUri);
  u.searchParams.set('error', error);
  u.searchParams.set('error_description', description);
  if (state) u.searchParams.set('state', state);
  return c.redirect(u.toString(), 302);
}

async function mintCodeAndRedirect(
  c: Context,
  input: {
    codes: Database['oauth']['codes'];
    userId: string;
    clientId: string;
    grantId: string;
    scopes: ApiTokenScope[];
    resourcePath: ResourcePath;
    redirectUri: string;
    codeChallenge: string;
    state: string;
  },
) {
  const { code, codeHash } = generateAuthCode();
  await input.codes.createAuthorizationCode({
    id: uuidv7(),
    codeHash,
    userId: input.userId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: 'S256',
    scopes: input.scopes,
    grantId: input.grantId,
    resourcePath: input.resourcePath,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  const u = new URL(input.redirectUri);
  u.searchParams.set('code', code);
  if (input.state) u.searchParams.set('state', input.state);
  return c.redirect(u.toString(), 302);
}

export interface AuthorizeOptions {
  issuer: string;
  sessionCookieName: string;
  db: Database;
}

export function registerOAuthAuthorizationRoutes<E extends Env>(app: Hono<E>, opts: AuthorizeOptions): void {
  app.get('/oauth/authorize', async (c) => {
    const url = new URL(c.req.url, 'http://x');
    const q = url.searchParams;
    const clientId = q.get('client_id') ?? '';
    const redirectUri = q.get('redirect_uri') ?? '';
    const state = q.get('state') ?? '';
    const codeChallenge = q.get('code_challenge') ?? '';

    const client = clientId ? await opts.db.oauth.clients.getClient({ clientId }) : null;
    if (!client) return errorPage(c, 'invalid_client', 'Unknown client_id');
    // The allow-list as configured now: a callback registered under an
    // earlier hosted-platform config gets no new code.
    if (!redirectMatches(client.redirectUris, redirectUri) || !isRedirectUriAllowed(redirectUri))
      return errorPage(c, 'invalid_redirect_uri', 'redirect_uri not registered');

    // Anyone can register a callback, so a malformed request stays here
    // rather than sending the browser to it.
    if (q.get('response_type') !== 'code') return errorPage(c, 'invalid_request', 'response_type must be "code"');
    if (q.get('code_challenge_method') !== 'S256')
      return errorPage(c, 'invalid_request', 'code_challenge_method must be S256');
    if (!codeChallenge) return errorPage(c, 'invalid_request', 'code_challenge is required');
    if (!state) return errorPage(c, 'invalid_request', 'state is required');

    const path = resourcePath(opts.issuer, q.get('resource'));
    if (!path) return errorPage(c, 'invalid_target', 'resource is not this Primer');
    const requested = requestedBundles(q.get('scope'));
    if (!requested) return errorPage(c, 'invalid_scope', 'unknown scope');

    const session = await consentSession(c, { cookieName: opts.sessionCookieName, sessions: opts.db.sessions });
    if (!session) {
      const returnTo = encodeURIComponent(`${url.pathname}${url.search}`);
      return c.redirect(`/auth/login?return_to=${returnTo}`, 302);
    }

    // Only a verified client's grant that already covers the request skips
    // the page, and the token gets what the person approved, not only what
    // this client asked for. Every other request asks again; approving a
    // different set replaces the grant. A service account's grant that holds
    // full access never skips it: a new code is a new credential (D11).
    const verified = verifiedName(client, redirectUri);
    const covering = verified
      ? await findCoveringGrant({
        grants: opts.db.oauth.grants,
        userId: session.user.id,
        clientId,
        resourcePath: path,
        scopes: expandBundles(requested),
      })
      : null;
    const existing = covering && !(await refusesFullAccess({ users: opts.db.users, userId: session.user.id, scopes: covering.scopes })) ? covering : null;
    if (existing) {
      return mintCodeAndRedirect(c, {
        codes: opts.db.oauth.codes,
        userId: session.user.id,
        clientId,
        grantId: existing.id,
        scopes: existing.scopes,
        resourcePath: path,
        redirectUri,
        codeChallenge,
        state,
      });
    }

    const csrf = await createConsentRequest({
      consentRequests: opts.db.oauth.consentRequests,
      sid: session.sid,
      userId: session.user.id,
      clientId,
      resourcePath: path,
      redirectUri,
      codeChallenge,
      state,
    });
    // An unverified client takes two approvals: first the person confirms
    // they started this sign-in, then they pick the permissions.
    const view = {
      clientName: verified ?? client.clientName,
      verified: verified !== null,
      redirectUri,
      account: session.user,
      csrf,
    };
    return verified ? renderConsent(c, view) : renderClientStep(c, view);
  });

  // Step 1 for an unverified client. The confirmation is recorded on the
  // single-use consent request, which step 2 then requires.
  app.post('/oauth/consent/confirm', async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const session = await consentSession(c, { cookieName: opts.sessionCookieName, sessions: opts.db.sessions });
    if (!session) return errorPage(c, 'not_authenticated', 'sign in to Primer in this browser first');
    if (form.get('started_here') !== 'on') {
      return errorPage(c, 'invalid_request', 'confirm that you started this sign-in yourself');
    }
    const csrf = form.get('csrf') ?? '';
    const req = await confirmConsentRequest({ consentRequests: opts.db.oauth.consentRequests, csrf, sid: session.sid });
    if (!req) {
      return errorPage(c, 'invalid_request', 'this approval form has expired or was already used; start again from the app');
    }
    const client = await opts.db.oauth.clients.getClient({ clientId: req.clientId });
    if (!client) return errorPage(c, 'invalid_client', 'Unknown client_id');
    // A pending consent is always stored with its callback; one without it
    // cannot be shown, and fails as a server error, as rendering it would.
    if (req.redirectUri === null) throw new Error('consent request has no redirect_uri');
    return renderConsent(c, {
      clientName: client.clientName,
      verified: false,
      redirectUri: req.redirectUri,
      account: session.user,
      csrf,
    });
  });

  // Everything but the decision, the ticked bundles and the label comes from
  // the consumed request row, never from the form.
  app.post('/oauth/consent', async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const session = await consentSession(c, { cookieName: opts.sessionCookieName, sessions: opts.db.sessions });
    if (!session) return errorPage(c, 'not_authenticated', 'sign in to Primer in this browser first');

    const req = await consumeConsentRequest({
      consentRequests: opts.db.oauth.consentRequests,
      csrf: form.get('csrf') ?? '',
      sid: session.sid,
    });
    if (!req || !req.redirectUri || !req.codeChallenge) {
      return errorPage(c, 'invalid_request', 'this approval form has expired or was already used; start again from the app');
    }
    const state = req.state ?? '';
    const client = await opts.db.oauth.clients.getClient({ clientId: req.clientId });
    if (!client) return errorPage(c, 'invalid_client', 'Unknown client_id');

    if (form.get('decision') !== 'allow') {
      return errorRedirect(c, req.redirectUri, 'access_denied', 'user denied consent', state);
    }
    // Checked again here, not only at the GET: the platform config may have
    // changed while the page was open.
    if (!isRedirectUriAllowed(req.redirectUri)) {
      return errorPage(c, 'invalid_redirect_uri', 'redirect_uri not registered');
    }
    if (!verifiedName(client, req.redirectUri) && !req.confirmedAt) {
      return errorPage(c, 'invalid_request', 'confirm that you started this sign-in before approving; start again from the app');
    }
    const bundles = approvedBundles(form, req.requested);
    if (!bundles) return errorPage(c, 'invalid_scope', 'a scope was approved that this page did not offer');
    if (bundles.length === 0) return errorRedirect(c, req.redirectUri, 'access_denied', 'no access approved', state);

    const scopes = expandBundles(bundles);
    if (await refusesFullAccess({ users: opts.db.users, userId: session.user.id, scopes })) {
      return errorPage(c, 'invalid_scope', 'a service account cannot approve full access; untick a permission');
    }
    const path: ResourcePath = req.resourcePath === '/' ? '/' : '/mcp';
    const grant = await createGrant({
      grants: opts.db.oauth.grants,
      userId: session.user.id,
      clientId: req.clientId,
      label: approvedLabel(form, verifiedName(client, req.redirectUri) ?? client.clientName),
      scopes,
      resourcePath: path,
    });
    return mintCodeAndRedirect(c, {
      codes: opts.db.oauth.codes,
      userId: session.user.id,
      clientId: req.clientId,
      grantId: grant.id,
      scopes,
      resourcePath: path,
      redirectUri: req.redirectUri,
      codeChallenge: req.codeChallenge,
      state,
    });
  });
}
