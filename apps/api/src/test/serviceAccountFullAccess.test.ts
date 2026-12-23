import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deleteApiTokens, deleteOAuthClients, deleteOAuthGrants, deleteSessions, deleteUsersByIdPrefix, readApiTokens, readOAuthGrants, seedOAuthGrantRow, seedSessionRow, seedUserRow } from '@primer/db/testing';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import { API_TOKEN_SCOPES, CONSENT_SCOPES, expandBundles } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { csrfMiddleware } from '../auth/csrf.ts';
import { registerOAuthAuthorizationRoutes } from '../auth/oauth/authorize.ts';
import { createClient } from '../auth/oauth/clients.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { generateToken } from '../auth/tokens.ts';
import { provision } from '../jobs/provision.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { createServiceAccount } from '../routes/serviceAccounts.testlib.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { getTestDatabase } from '../testing/database.ts';
import { asUserJson } from './harness.ts';

const db = getTestDatabase();

/**
 * D11: for a principal flagged users.is_service_account, no single key or grant holds full access,
 * wherever a credential can be created for it. One row per place a credential
 * is created; each is tried with every form of full access it accepts, with a
 * request below full access (which must still work), and for a person (who is
 * not affected, so a refusal can only come from the flag).
 */

const ISSUER = 'https://idp.example.test';
const ADMIN_ID = 'fa-admin';
const ADMIN_EMAIL = `${ADMIN_ID}@polygon.technology`;
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

type Form = string;
interface MintPath {
  name: string;
  /** Every form of full access this path accepts. */
  fullForms: Form[];
  /** Whether the path serves people too (the admin routes only ever serve service accounts). */
  servesPeople: boolean;
  /** True when a credential was created. `form` is one of fullForms, or 'below'. */
  attempt(form: Form | 'below', flagged: boolean): Promise<boolean>;
}

const newId = () => `fa-${Math.random().toString(36).slice(2, 10)}`;

async function seedUser(flagged: boolean): Promise<string> {
  const id = newId();
  await seedUserRow({ database: db, id, email: `${id}@polygon.technology`, displayName: id, isServiceAccount: flagged });
  return id;
}

async function withMockApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-sa-full-access-'));
  try {
    return await fn(
      createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), mockMultiResolver),
        adminEmails: [ADMIN_EMAIL],
      })),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const REST_FORMS: Record<string, unknown> = {
  full: 'full',
  'all five bundles': [...CONSENT_SCOPES],
  'fine scopes adding up to full': [...API_TOKEN_SCOPES],
  below: ['read'],
};

const adminRoute: MintPath = {
  name: 'POST /api/service-accounts/:accountId/tokens',
  fullForms: ['full', 'all five bundles', 'fine scopes adding up to full'],
  servesPeople: false,
  attempt: (form) =>
    withMockApp(async (app) => {
      const account = await createServiceAccount(app, ADMIN_ID, `Bot ${newId()}`);
      const res = await app.request(`/api/service-accounts/${account.id}/tokens`, {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'k', scopes: REST_FORMS[form] }),
      });
      return res.status === 201;
    }),
};

const personalRoute: MintPath = {
  name: 'POST /api/tokens',
  fullForms: ['full', 'all five bundles', 'fine scopes adding up to full'],
  servesPeople: true,
  attempt: (form, flagged) =>
    withMockApp(async (app) => {
      const id = await seedUser(flagged);
      const res = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(id),
        body: JSON.stringify({ name: 'k', scopes: REST_FORMS[form] }),
      });
      return res.status === 201;
    }),
};

const provisionJob: MintPath = {
  name: 'provision',
  fullForms: ['full', 'all five bundles'],
  servesPeople: true,
  attempt: async (form, flagged) => {
    process.env.OKTA_ISSUER = ISSUER;
    const id = newId();
    const t = generateToken();
    const scopes = form === 'full' ? 'full' : form === 'below' ? ['read'] : [...CONSENT_SCOPES];
    try {
      await provision(getTestDatabase().provisioning, {
        principal: { issuer: ISSUER, subject: id, email: `${id}@polygon.technology`, name: id, serviceAccount: flagged },
        key: { sha256: t.tokenHash, prefix: t.tokenPrefix, label: 'k', scopes: scopes as 'full' },
      });
    } catch {
      return false;
    }
    return (await readApiTokens({ database: db, userId: id })).length === 1;
  },
};

function oauthApp(): Hono {
  const app = new Hono();
  app.use('*', csrfMiddleware);
  registerOAuthAuthorizationRoutes(app, { issuer: 'http://localhost:5173', sessionCookieName: 'primer_sid', db: getTestDatabase() });
  return app;
}

async function seedSignedIn(flagged: boolean): Promise<{ userId: string; cookie: string; clientId: string }> {
  const userId = await seedUser(flagged);
  const sid = `s-${Math.random().toString(36).slice(2, 26)}`;
  await seedSessionRow({ database: db, id: sid, userId, expiresAt: new Date(Date.now() + 24 * 3600 * 1000) });
  const client = await createClient({
    clients: getTestDatabase().oauth.clients,
    clientName: 'Claude',
    redirectUris: [REDIRECT_URI],
    grantTypes: ['authorization_code', 'refresh_token'],
  });
  return { userId, cookie: `primer_sid=${sid}`, clientId: client.clientId };
}

const authorizeUrl = (clientId: string) =>
  `/oauth/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
    state: 'xyz',
    scope: 'primer',
  })}`;

const grantCount = async (userId: string) =>
  (await readOAuthGrants({ database: db, userId: userId })).length;

const consentPage: MintPath = {
  name: 'POST /oauth/consent',
  fullForms: ['Full access switch', 'all five bundles ticked'],
  servesPeople: true,
  attempt: async (form, flagged) => {
    const { userId, cookie, clientId } = await seedSignedIn(flagged);
    const app = oauthApp();
    const page = await app.request(authorizeUrl(clientId), { headers: { cookie } });
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
    const fields: [string, string][] =
      form === 'Full access switch'
        ? [['full_access', 'on']]
        : form === 'below'
          ? [['scope', 'read']]
          : CONSENT_SCOPES.map((b) => ['scope', b]);
    const res = await app.request('/oauth/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams([['csrf', csrf], ['decision', 'allow'], ...fields]).toString(),
    });
    return res.status === 302 && (await grantCount(userId)) === 1;
  },
};

const heldGrant: MintPath = {
  name: 'GET /oauth/authorize with an existing full-access grant',
  fullForms: ['existing grant holds every scope'],
  servesPeople: true,
  attempt: async (form, flagged) => {
    const { userId, cookie, clientId } = await seedSignedIn(flagged);
    await seedOAuthGrantRow({ database: db,
      id: uuidv7(),
      userId,
      clientId,
      scopes: form === 'below' ? expandBundles(['read', 'write', 'share']) : expandBundles([...CONSENT_SCOPES]),
    });
    const res = await oauthApp().request(authorizeUrl(clientId), { headers: { cookie } });
    // A code goes out only on a redirect; the page that asks again is a 200.
    return res.status === 302 && (res.headers.get('location') ?? '').includes('code=');
  },
};

// Forms of full access per path: the REST routes take all three (\`full\`, all five bundles, fine scopes adding up to
// it). provision takes bundle names or \`full\` only (fine scopes are not an input), and the consent page takes bundles
// only (its Full access switch, or all five ticked). The held-grant path has no input: the grant already exists.
const PATHS = [adminRoute, personalRoute, provisionJob, consentPage, heldGrant];

beforeEach(async () => {
  await deleteApiTokens({ database: db });
  await deleteOAuthGrants({ database: db });
  await deleteSessions({ database: db });
  await deleteUsersByIdPrefix({ database: db, prefixes: ['fa-', 'service-bot-'] });
  await deleteOAuthClients({ database: db });
  await seedUserRow({ database: db, id: ADMIN_ID, email: ADMIN_EMAIL, displayName: ADMIN_ID });
});

describe('no single key or grant of a service account holds full access (D11)', () => {
  for (const path of PATHS) {
    describe(path.name, () => {
      for (const form of path.fullForms) {
        it(`refuses ${form}`, async () => {
          expect(await path.attempt(form, true)).toBe(false);
        });
      }
      // Below full access still works: the refusal is about full access, not about service accounts.
      it('still creates a credential below full access', async () => {
        expect(await path.attempt('below', true)).toBe(true);
      });
      if (path.servesPeople) {
        it('does not refuse a person', async () => {
          expect(await path.attempt(path.fullForms[0]!, false)).toBe(true);
        });
      }
    });
  }
});
