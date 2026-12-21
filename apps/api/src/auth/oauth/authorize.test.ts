import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import { expandBundles } from '@polygonlabs/primer-api-types';

import { db } from '../../db/client.ts';
import {
  oauthAuthorizationCodes,
  oauthClients,
  oauthGrants,
  sessions,
  users,
} from '../../db/schema.ts';
import { getTestDatabase } from '../../testing/database.ts';
import { csrfMiddleware } from '../csrf.ts';
import { registerOAuthAuthorizationRoutes } from './authorize.ts';
import { createClient } from './clients.ts';
import { PLATFORM_ENV, withHostedPlatform } from './testlib.ts';

const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

async function seedUserAndSession(): Promise<{ userId: string; sid: string }> {
  const userId = `u-${Math.random().toString(36).slice(2, 8)}`;
  await db.insert(users).values({ id: userId, email: `${userId}@x.test`, displayName: userId });
  const sid = `s-${Math.random().toString(36).slice(2, 24)}`;
  await db.insert(sessions).values({
    id: sid,
    userId,
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
  });
  return { userId, sid };
}

function makeApp(): Hono {
  const app = new Hono();
  app.use('*', csrfMiddleware);
  registerOAuthAuthorizationRoutes(app, { issuer: 'http://localhost:5173', sessionCookieName: 'primer_sid', db: getTestDatabase() });
  return app;
}

beforeEach(async () => {
  await db.delete(oauthAuthorizationCodes);
  await db.delete(oauthGrants);
  await db.delete(oauthClients);
  await db.delete(sessions);
  await db.execute(sql`DELETE FROM users WHERE id LIKE 'u-%' OR id LIKE 'mcp-%'`);
});

function authorizeUrl(clientId: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
    state: 'xyz',
    scope: 'primer',
    ...extra,
  });
  return `/oauth/authorize?${params.toString()}`;
}

describe('GET /oauth/authorize', () => {
  it('302s to /auth/login when the session cookie is missing', async () => {
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'C',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    const res = await makeApp().request(authorizeUrl(client.clientId));
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '';
    expect(loc.startsWith('/auth/login?return_to=')).toBe(true);
    expect(decodeURIComponent(loc.split('return_to=')[1])).toContain('/oauth/authorize');
  });

  it('renders a consent form when the session is valid and no prior consent exists', async () => {
    const { sid } = await seedUserAndSession();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'Claude',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    const res = await makeApp().request(authorizeUrl(client.clientId), {
      headers: { cookie: `primer_sid=${sid}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toContain('Claude');
    expect(html).toContain('Allow');
    expect(html).toContain('Deny');
    // Every scope is offered whatever was requested (here the default
    // 'primer'): read, write and share ticked; share_external and delete not.
    const box = (scope: string) => new RegExp(`<input type="checkbox" name="scope" value="${scope}"( checked)?>`).exec(html)?.[1];
    expect(['read', 'write', 'share'].map(box)).toEqual([' checked', ' checked', ' checked']);
    expect(html).toMatch(/name="scope" value="share_external">/);
    expect(html).toMatch(/name="scope" value="delete">/);
    expect(html).toContain('name="full_access"');
    expect(html).toContain('name="label"');
    expect(html).toContain('claude.ai');
    expect(html).not.toContain('your own computer');
    // Session id must not be leaked into the rendered HTML.
    expect(html).not.toContain(sid);
  });

  it('skips the form and 302s with a code when consent already exists', async () => {
    const { userId, sid } = await seedUserAndSession();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'Claude',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    await db.insert(oauthGrants).values({
      id: uuidv7(),
      userId,
      clientId: client.clientId,
      scopes: expandBundles(['read', 'write', 'share']),
    });
    const res = await makeApp().request(authorizeUrl(client.clientId), {
      headers: { cookie: `primer_sid=${sid}` },
    });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location') ?? '', 'http://x');
    expect(loc.origin + loc.pathname).toBe(REDIRECT_URI);
    expect(loc.searchParams.get('code')).toBeTruthy();
    expect(loc.searchParams.get('state')).toBe('xyz');

    const codes = await db.execute(sql`SELECT COUNT(*)::int AS n FROM oauth_authorization_codes`);
    expect((codes as unknown as { n: number }[])[0].n).toBe(1);
  });

  it('renders an error page for an unknown redirect_uri (no redirect)', async () => {
    const { sid } = await seedUserAndSession();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'C',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    const res = await makeApp().request(
      authorizeUrl(client.clientId, { redirect_uri: 'https://evil.example.com/cb' }),
      { headers: { cookie: `primer_sid=${sid}` } },
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('invalid_redirect_uri');
  });

  it('a malformed request stays on Primer: missing code_challenge is an error page', async () => {
    const { sid } = await seedUserAndSession();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'C',
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    const params = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge_method: 'S256',
      state: 'xyz',
      scope: 'primer',
    });
    const res = await makeApp().request(`/oauth/authorize?${params.toString()}`, {
      headers: { cookie: `primer_sid=${sid}` },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toContain('invalid_request');
  });

  it('an unverified client always gets the page, marked unverified, with its callback host', async () => {
    const { userId, sid } = await seedUserAndSession();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'Claude',
      redirectUris: ['http://127.0.0.1/callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    await db.insert(oauthGrants).values({
      id: uuidv7(),
      userId,
      clientId: client.clientId,
      scopes: expandBundles(['read', 'write', 'share']),
    });
    const res = await makeApp().request(
      authorizeUrl(client.clientId, { redirect_uri: 'http://127.0.0.1:51234/callback' }),
      { headers: { cookie: `primer_sid=${sid}` } },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('unverified');
    expect(html).toContain('127.0.0.1:51234');
    expect(html).toContain('returns to a program on your own computer (localhost)');
  });

  it('a covering grant is not reused when the client also registered another callback', async () => {
    const { userId, sid } = await seedUserAndSession();
    const client = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'Claude',
      redirectUris: [REDIRECT_URI, 'http://127.0.0.1/callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    await db.insert(oauthGrants).values({
      id: uuidv7(),
      userId,
      clientId: client.clientId,
      scopes: expandBundles(['read', 'write', 'share']),
    });
    const res = await makeApp().request(authorizeUrl(client.clientId), { headers: { cookie: `primer_sid=${sid}` } });
    expect(res.status).toBe(200);
  });
});

async function openConsent(clientId: string, sid: string, extra: Record<string, string> = {}): Promise<string> {
  const res = await makeApp().request(authorizeUrl(clientId, extra), { headers: { cookie: `primer_sid=${sid}` } });
  expect(res.status).toBe(200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await res.text())?.[1];
  expect(csrf).toBeTruthy();
  return csrf!;
}

function submit(sid: string, fields: [string, string][]) {
  return makeApp().request('/oauth/consent', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `primer_sid=${sid}` },
    body: new URLSearchParams(fields).toString(),
  });
}

const claudeClient = () =>
  createClient({ clients: getTestDatabase().oauth.clients, clientName: 'Claude', redirectUris: [REDIRECT_URI], grantTypes: ['authorization_code', 'refresh_token'] });

describe('POST /oauth/consent', () => {
  it('records the grant with the ticked scopes and label, and 302s with a code', async () => {
    const { userId, sid } = await seedUserAndSession();
    const client = await claudeClient();
    const csrf = await openConsent(client.clientId, sid);
    const res = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read'], ['label', 'My <laptop>']]);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location') ?? '', 'http://x');
    expect(loc.searchParams.get('code')).toBeTruthy();
    expect(loc.searchParams.get('state')).toBe('xyz');

    const grants = (await db.execute(sql`SELECT user_id AS "userId", label, scopes FROM oauth_consents`)) as unknown as {
      userId: string;
      label: string;
      scopes: string[];
    }[];
    expect(grants).toEqual([{ userId, label: 'My <laptop>', scopes: ['documents:read', 'users:read'] }]);
  });

  it('302s with error=access_denied on Deny (and no grant is created)', async () => {
    const { sid } = await seedUserAndSession();
    const client = await claudeClient();
    const csrf = await openConsent(client.clientId, sid);
    const res = await submit(sid, [['csrf', csrf], ['decision', 'deny']]);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location') ?? '', 'http://x').searchParams.get('error')).toBe('access_denied');
    const n = (await db.execute(sql`SELECT COUNT(*)::int AS n FROM oauth_consents`)) as unknown as { n: number }[];
    expect(n[0].n).toBe(0);
  });

  it('consent transaction is single-use and session-bound', async () => {
    const { sid } = await seedUserAndSession();
    const other = await seedUserAndSession();
    const client = await claudeClient();
    const allow: [string, string][] = [['decision', 'allow'], ['scope', 'read']];

    // Another session's cookie cannot use the form, and does not burn it.
    const csrf = await openConsent(client.clientId, sid);
    expect((await submit(other.sid, [['csrf', csrf], ...allow])).status).toBe(400);
    // Forged or missing token.
    expect((await submit(sid, [['csrf', 'forged'], ...allow])).status).toBe(400);
    expect((await submit(sid, allow)).status).toBe(400);
    // The real submit works once.
    expect((await submit(sid, [['csrf', csrf], ...allow])).status).toBe(302);
    expect((await submit(sid, [['csrf', csrf], ...allow])).status).toBe(400);

    // A scope the page never offered is refused, and the grant is unchanged.
    const bogus = await openConsent(client.clientId, sid, { scope: 'read write' });
    const added = await submit(sid, [['csrf', bogus], ['decision', 'allow'], ['scope', 'read'], ['scope', 'decide']]);
    expect(added.status).toBe(400);
    const grants = (await db.execute(sql`SELECT scopes FROM oauth_consents`)) as unknown as { scopes: string[] }[];
    expect(grants.map((g) => g.scopes)).toEqual([['documents:read', 'users:read']]);
  });

  it('approving a different set replaces the grant; the same set keeps it', async () => {
    const { sid } = await seedUserAndSession();
    const client = await claudeClient();
    const grantIds = async () =>
      ((await db.execute(sql`SELECT id, scopes FROM oauth_consents`)) as unknown as { id: string; scopes: string[] }[]);
    const approve = async (scopes: string[]) => {
      const csrf = await openConsent(client.clientId, sid, { scope: 'read write share share_external' });
      const res = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ...scopes.map((b): [string, string] => ['scope', b])]);
      expect(res.status).toBe(302);
      return grantIds();
    };
    const [first] = await approve(['read', 'write']);
    const [same] = await approve(['read', 'write']);
    expect(same.id).toBe(first.id);
    // Narrower is a different set too: a new grant replaces the old one.
    const after = await approve(['read']);
    expect(after).toHaveLength(1);
    expect(after[0].id).not.toBe(first.id);
    expect(after[0].scopes).toEqual(['documents:read', 'users:read']);
  });

  it('an existing grant skips the prompt only within its ceiling', async () => {
    const { sid } = await seedUserAndSession();
    const client = await claudeClient();
    const csrf = await openConsent(client.clientId, sid, { scope: 'read' });
    expect((await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']])).status).toBe(302);

    const within = await makeApp().request(authorizeUrl(client.clientId, { scope: 'read' }), {
      headers: { cookie: `primer_sid=${sid}` },
    });
    expect(within.status).toBe(302);
    const wider = await makeApp().request(authorizeUrl(client.clientId, { scope: 'read write' }), {
      headers: { cookie: `primer_sid=${sid}` },
    });
    expect(wider.status).toBe(200);
    const otherAudience = await makeApp().request(
      authorizeUrl(client.clientId, { scope: 'read', resource: 'http://localhost:5173' }),
      { headers: { cookie: `primer_sid=${sid}` } },
    );
    expect(otherAudience.status).toBe(200);
  });

  it('a skipped prompt issues what the grant holds, not only what was asked', async () => {
    const { sid } = await seedUserAndSession();
    const client = await claudeClient();
    const csrf = await openConsent(client.clientId, sid, { scope: 'primer' });
    const ticked = ['read', 'write', 'share', 'delete'].map((b): [string, string] => ['scope', b]);
    expect((await submit(sid, [['csrf', csrf], ['decision', 'allow'], ...ticked])).status).toBe(302);
    await db.execute(sql`DELETE FROM oauth_authorization_codes`);

    const again = await makeApp().request(authorizeUrl(client.clientId, { scope: 'primer' }), {
      headers: { cookie: `primer_sid=${sid}` },
    });
    expect(again.status).toBe(302);
    const [code] = (await db.execute(sql`SELECT scopes FROM oauth_authorization_codes`)) as unknown as { scopes: string[] }[];
    expect(code.scopes).toContain('documents:delete');
  });
});

describe('two approvals for an unverified client', () => {
  const LOOPBACK = 'http://127.0.0.1:51234/callback';
  const loopbackClient = () =>
    createClient({ clients: getTestDatabase().oauth.clients, clientName: 'Agent', redirectUris: ['http://127.0.0.1/callback'], grantTypes: ['authorization_code', 'refresh_token'] });

  async function stepOne(clientId: string, sid: string): Promise<{ html: string; csrf: string }> {
    const res = await makeApp().request(authorizeUrl(clientId, { redirect_uri: LOOPBACK }), { headers: { cookie: `primer_sid=${sid}` } });
    expect(res.status).toBe(200);
    const html = await res.text();
    return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)![1] };
  }

  function confirm(sid: string, fields: [string, string][]) {
    return makeApp().request('/oauth/consent/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `primer_sid=${sid}` },
      body: new URLSearchParams(fields).toString(),
    });
  }

  const grantCount = async () =>
    ((await db.execute(sql`SELECT COUNT(*)::int AS n FROM oauth_consents`)) as unknown as { n: number }[])[0].n;

  it('step 1 shows the client, its host, the warning and the account, with an unticked box and no permissions', async () => {
    const { userId, sid } = await seedUserAndSession();
    const client = await loopbackClient();
    const { html } = await stepOne(client.clientId, sid);
    expect(html).toContain('unverified');
    expect(html).toContain('127.0.0.1:51234');
    expect(html).toContain('returns to a program on your own computer (localhost)');
    expect(html).toContain(userId);
    expect(html).toMatch(/<input type="checkbox" name="started_here" value="on" id="started_here" required>/);
    expect(html).toContain('go.disabled = !box.checked');
    expect(html).not.toContain('name="scope"');
  });

  it('step 2 is refused without step 1', async () => {
    const { sid } = await seedUserAndSession();
    const client = await loopbackClient();
    const { csrf } = await stepOne(client.clientId, sid);
    const res = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']]);
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(await grantCount()).toBe(0);
  });

  it('step 1 is refused without the checkbox, and step 2 stays closed', async () => {
    const { sid } = await seedUserAndSession();
    const client = await loopbackClient();
    const { csrf } = await stepOne(client.clientId, sid);
    const res = await confirm(sid, [['csrf', csrf]]);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('name="scope"');
    const after = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']]);
    expect(after.status).toBe(400);
    expect(await grantCount()).toBe(0);
  });

  it('both steps in order issue a code; the confirmation is single-use', async () => {
    const { sid } = await seedUserAndSession();
    const client = await loopbackClient();
    const { csrf } = await stepOne(client.clientId, sid);
    const page = await confirm(sid, [['csrf', csrf], ['started_here', 'on']]);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('name="scope"');
    expect(html).toContain('127.0.0.1:51234');
    expect((await confirm(sid, [['csrf', csrf], ['started_here', 'on']])).status).toBe(400);
    const res = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']]);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(LOOPBACK);
    expect(loc.searchParams.get('code')).toBeTruthy();
  });

  it('step 1 is bound to the session that opened it', async () => {
    const { sid } = await seedUserAndSession();
    const other = await seedUserAndSession();
    const client = await loopbackClient();
    const { csrf } = await stepOne(client.clientId, sid);
    expect((await confirm(other.sid, [['csrf', csrf], ['started_here', 'on']])).status).toBe(400);
  });

  it('the verified claude.ai client keeps a single page', async () => {
    const { sid } = await seedUserAndSession();
    const client = await claudeClient();
    const res = await makeApp().request(authorizeUrl(client.clientId), { headers: { cookie: `primer_sid=${sid}` } });
    const html = await res.text();
    expect(html).toContain('name="scope"');
    expect(html).not.toContain('started_here');
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
    const done = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']]);
    expect(done.status).toBe(302);
  });
});

describe('a hosted platform instance is a known client', () => {
  withHostedPlatform();
  const INSTANCE = 'https://alice.agents.example.com/primer/callback';
  const instanceClient = (uris = [INSTANCE]) =>
    createClient({ clients: getTestDatabase().oauth.clients, clientName: 'Totally Legit App', redirectUris: uris, grantTypes: ['authorization_code', 'refresh_token'] });
  const open = (clientId: string, sid: string) =>
    makeApp().request(authorizeUrl(clientId, { redirect_uri: INSTANCE }), { headers: { cookie: `primer_sid=${sid}` } });

  it('gets the single scopes page under the configured name and its host, and approving needs no step 1', async () => {
    const { sid } = await seedUserAndSession();
    const client = await instanceClient();
    const res = await open(client.clientId, sid);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<strong>Example Agents</strong> wants access');
    expect(html).toContain('alice.agents.example.com');
    expect(html).not.toContain('Totally Legit App');
    expect(html).not.toContain('unverified');
    expect(html).not.toContain('started_here');
    expect(html).toContain('name="scope"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
    const done = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']]);
    expect(done.status).toBe(302);
    const loc = new URL(done.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(INSTANCE);
    expect(loc.searchParams.get('code')).toBeTruthy();
  });

  it('skips the page when a grant already covers the request', async () => {
    const { userId, sid } = await seedUserAndSession();
    const client = await instanceClient();
    await db.insert(oauthGrants).values({
      id: uuidv7(),
      userId,
      clientId: client.clientId,
      scopes: expandBundles(['read', 'write', 'share']),
    });
    const res = await open(client.clientId, sid);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBeTruthy();
  });

  it('is unverified when it registered a second instance host', async () => {
    const { sid } = await seedUserAndSession();
    const client = await instanceClient([INSTANCE, 'https://bob.agents.example.com/primer/callback']);
    const html = await (await open(client.clientId, sid)).text();
    expect(html).toContain('started_here');
    expect(html).toContain('Totally Legit App');
    expect(html).toContain('unverified');
    expect(html).not.toContain('Example Agents');
  });

  it('gets no code at step 2 when the platform config is removed after the page opened', async () => {
    const { sid } = await seedUserAndSession();
    const client = await instanceClient([INSTANCE, 'http://127.0.0.1/callback']);
    const html = await (await open(client.clientId, sid)).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
    const confirmed = await makeApp().request('/oauth/consent/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `primer_sid=${sid}` },
      body: new URLSearchParams([['csrf', csrf], ['started_here', 'on']]).toString(),
    });
    expect(confirmed.status).toBe(200);
    for (const k of Object.keys(PLATFORM_ENV)) delete process.env[k];
    const res = await submit(sid, [['csrf', csrf], ['decision', 'allow'], ['scope', 'read']]);
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toContain('redirect_uri not registered');
    expect(await db.select().from(oauthGrants)).toHaveLength(0);
  });

  describe('once the platform is no longer configured', () => {
    withHostedPlatform(false);

    it('its registered callback gets no new code', async () => {
      const { sid } = await seedUserAndSession();
      const client = await instanceClient();
      const res = await open(client.clientId, sid);
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    });
  });
});
