// SCIM deprovisioning (spec D14): the request shapes Okta sends, and what a
// deactivation ends.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../app.ts';
import { db } from '../db/client.ts';
import { documents, sessions, users } from '../db/schema.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { makeOktaResolver } from '../auth/resolver.ts';
import { makeMockOktaAdapter, type OktaClaims } from '../auth/okta.ts';
import { bearer, seedGrant, seedKey } from '../test/credentials.ts';

type App = ReturnType<typeof createApp>;

const TOKEN = 'scim-test-token-0123456789';
const SCIM = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/scim+json' };
const ALICE: OktaClaims = { sub: '00u-alice', email: 'alice@example.test', name: 'Alice Example' };

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function makeApp(opts: { scimToken?: string; claims?: OktaClaims } = {}): Promise<App> {
  const root = await mkdtemp(join(tmpdir(), 'primer-scim-'));
  roots.push(root);
  return createApp({
    storage: new FilesystemStorage(root),
    notifier: new NoopNotifier(),
    userResolver: composeResolvers(makeOAuthBearerResolver(), makeBearerResolver(), makeOktaResolver({ cookieName: 'primer_sid' })),
    oktaAdapter: makeMockOktaAdapter({ claims: opts.claims ?? ALICE }),
    authCookieName: 'primer_sid',
    authStateCookieName: 'primer_auth_state',
    authBaseUrl: 'http://localhost:5173',
    scimToken: 'scimToken' in opts ? opts.scimToken : TOKEN,
  });
}

/** Signs in through the OIDC callback; the session cookie, or the refusal. */
async function signIn(app: App): Promise<{ status: number; cookie: string | null; body: string }> {
  const login = await app.request('/auth/login', { redirect: 'manual' });
  const state = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const res = await app.request('/auth/callback?code=c&state=mock-state', { redirect: 'manual', headers: { cookie: state } });
  const sid = (res.headers.get('set-cookie') ?? '').split(/,\s*/).find((c) => c.startsWith('primer_sid=') && !c.startsWith('primer_sid=;'));
  return { status: res.status, cookie: sid ? sid.split(';')[0]! : null, body: await res.text() };
}

const scimJson = async (res: Response) => (await res.json()) as Record<string, any>;
const deactivateBody = { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: false } }] };
const reactivateBody = { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: true } }] };

function patch(app: App, id: string, body: unknown) {
  return app.request(`/scim/v2/Users/${encodeURIComponent(id)}`, { method: 'PATCH', headers: SCIM, body: JSON.stringify(body) });
}

const me = (app: App, headers: Record<string, string>) => app.request('/api/me', { headers });

describe('SCIM: enabling and authenticating', () => {
  it('is 404 when SCIM_TOKEN is unset', async () => {
    const prev = process.env.SCIM_TOKEN;
    delete process.env.SCIM_TOKEN;
    try {
      const app = await makeApp({ scimToken: undefined });
      expect((await app.request('/scim/v2/Users', { headers: SCIM })).status).toBe(404);
      expect((await app.request('/scim/v2/ServiceProviderConfig')).status).toBe(404);
    } finally {
      if (prev !== undefined) process.env.SCIM_TOKEN = prev;
    }
  });

  it('is 401 without the token or with a wrong one', async () => {
    const app = await makeApp();
    expect((await app.request('/scim/v2/Users')).status).toBe(401);
    const wrong = await app.request('/scim/v2/Users', { headers: { authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    expect((await scimJson(wrong)).schemas).toEqual(['urn:ietf:params:scim:api:messages:2.0:Error']);
    // A person's credential is not the provider's token.
    const key = await seedKey('mock-user-1', 'k', ['documents:read']);
    expect((await app.request('/scim/v2/Users', { headers: bearer(key.token) })).status).toBe(401);
  });

  it('serves ServiceProviderConfig', async () => {
    const app = await makeApp();
    const res = await app.request('/scim/v2/ServiceProviderConfig', { headers: SCIM });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/scim+json');
    expect((await scimJson(res)).patch).toEqual({ supported: true });
  });
});

describe('SCIM: Okta request shapes', () => {
  it('finds no one, creates a person, then finds them by userName', async () => {
    const app = await makeApp();
    const filter = encodeURIComponent('userName eq "bob@example.test"');
    const none = await scimJson(await app.request(`/scim/v2/Users?filter=${filter}&startIndex=1&count=100`, { headers: SCIM }));
    expect(none).toMatchObject({ totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] });

    const created = await app.request('/scim/v2/Users', {
      method: 'POST',
      headers: SCIM,
      body: JSON.stringify({
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: 'bob@example.test',
        name: { givenName: 'Bob', familyName: 'Example' },
        emails: [{ primary: true, value: 'bob@example.test', type: 'work' }],
        displayName: 'Bob Example',
        locale: 'en-US',
        externalId: '00u-bob',
        groups: [],
        password: 'ignored',
        active: true,
      }),
    });
    expect(created.status).toBe(201);
    const bob = await scimJson(created);
    expect(bob).toMatchObject({ userName: 'bob@example.test', displayName: 'Bob Example', active: true });
    expect(bob.id).toMatch(/^scim:/);

    const found = await scimJson(await app.request(`/scim/v2/Users?filter=${encodeURIComponent('userName eq "BOB@example.test"')}`, { headers: SCIM }));
    expect(found.totalResults).toBe(1);
    expect(found.Resources[0].id).toBe(bob.id);
    expect((await scimJson(await app.request(`/scim/v2/Users/${bob.id}`, { headers: SCIM }))).id).toBe(bob.id);
    expect((await app.request('/scim/v2/Users/nobody', { headers: SCIM })).status).toBe(404);
  });

  it('a create for someone who already signed in links to them', async () => {
    const app = await makeApp();
    await signIn(app);
    const res = await app.request('/scim/v2/Users', {
      method: 'POST',
      headers: SCIM,
      body: JSON.stringify({ userName: 'Alice@Example.test', active: true }),
    });
    expect(res.status).toBe(201);
    expect((await scimJson(res)).id).toBe(ALICE.sub);
  });

  it('a first sign-in adopts the person the provider created', async () => {
    const app = await makeApp();
    const created = await scimJson(
      await app.request('/scim/v2/Users', { method: 'POST', headers: SCIM, body: JSON.stringify({ userName: 'alice@example.test' }) }),
    );
    const { cookie } = await signIn(app);
    expect(cookie).not.toBeNull();
    const body = (await (await me(app, { cookie: cookie! })).json()) as { id: string };
    expect(body.id).toBe(created.id);
    expect(await db.select().from(users).where(eq(users.id, ALICE.sub))).toHaveLength(0);
  });

  it('rejects filters other than userName eq', async () => {
    const app = await makeApp();
    const res = await app.request(`/scim/v2/Users?filter=${encodeURIComponent('emails co "x"')}`, { headers: SCIM });
    expect(res.status).toBe(400);
    expect((await scimJson(res)).scimType).toBe('invalidFilter');
  });

  it('lists people a page at a time for import', async () => {
    const app = await makeApp();
    const page = await scimJson(await app.request('/scim/v2/Users?startIndex=1&count=1', { headers: SCIM }));
    expect(page.itemsPerPage).toBe(1);
    expect(page.totalResults).toBeGreaterThanOrEqual(1);
  });
});

describe('SCIM: deactivation ends access', () => {
  it('ends a live session, an API key, an OAuth token and an open stream, and blocks sign-in', async () => {
    const app = await makeApp();
    const { cookie } = await signIn(app);
    const session = { cookie: cookie! };
    const key = await seedKey(ALICE.sub, 'laptop', ['documents:read']);
    const oauth = await seedGrant(ALICE.sub, 'Connector', ['read']);
    const documentId = uuidv7();
    await db.insert(documents).values({ id: documentId, title: 'Doc', uploaderId: ALICE.sub });

    expect((await me(app, session)).status).toBe(200);
    expect((await me(app, bearer(key.token))).status).toBe(200);
    expect((await me(app, bearer(oauth))).status).toBe(200);
    const stream = await app.request(`/api/documents/${documentId}/events/stream`, { headers: session });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();

    const res = await patch(app, ALICE.sub, deactivateBody);
    expect(res.status).toBe(200);
    expect((await scimJson(res)).active).toBe(false);

    expect((await me(app, session)).status).toBe(401);
    expect((await me(app, bearer(key.token))).status).toBe(401);
    expect((await me(app, bearer(oauth))).status).toBe(401);
    expect(await db.select().from(sessions).where(eq(sessions.userId, ALICE.sub))).toHaveLength(0);

    const ended = await Promise.race([
      (async () => {
        for (;;) if ((await reader.read()).done) return 'ended';
      })(),
      new Promise((resolve) => setTimeout(() => resolve('open'), 3000)),
    ]);
    expect(ended).toBe('ended');

    const again = await signIn(app);
    expect(again.status).toBe(403);
    expect(again.cookie).toBeNull();
    expect(again.body).toContain('turned off');
  });

  it('reactivation lets the person sign in afresh; nothing revoked comes back', async () => {
    const app = await makeApp();
    const { cookie } = await signIn(app);
    const key = await seedKey(ALICE.sub, 'laptop', ['documents:read']);
    const oauth = await seedGrant(ALICE.sub, 'Connector', ['read']);
    await patch(app, ALICE.sub, deactivateBody);

    const res = await patch(app, ALICE.sub, reactivateBody);
    expect((await scimJson(res)).active).toBe(true);
    expect((await me(app, { cookie: cookie! })).status).toBe(401);
    expect((await me(app, bearer(key.token))).status).toBe(401);
    expect((await me(app, bearer(oauth))).status).toBe(401);

    const fresh = await signIn(app);
    expect(fresh.status).toBe(302);
    expect((await me(app, { cookie: fresh.cookie! })).status).toBe(200);
  });

  it('honours active from a path-form PATCH, a PUT and a DELETE', async () => {
    const app = await makeApp();
    await signIn(app);
    const pathForm = await patch(app, ALICE.sub, { Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
    expect((await scimJson(pathForm)).active).toBe(false);

    const put = await app.request(`/scim/v2/Users/${ALICE.sub}`, {
      method: 'PUT',
      headers: SCIM,
      body: JSON.stringify({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'alice@example.test', active: true }),
    });
    expect((await scimJson(put)).active).toBe(true);

    const del = await app.request(`/scim/v2/Users/${ALICE.sub}`, { method: 'DELETE', headers: SCIM });
    expect(del.status).toBe(204);
    const [row] = await db.select().from(users).where(eq(users.id, ALICE.sub));
    expect(row!.disabledAt).not.toBeNull();
    expect((await app.request('/scim/v2/Users/nobody', { method: 'DELETE', headers: SCIM })).status).toBe(404);
  });

  it("turns off every principal with the person's email, not only the one the provider linked", async () => {
    const app = await makeApp();
    await db.insert(users).values({ id: 'scim:older', email: 'ALICE@example.test', displayName: 'Alice' });
    // A row for the same person under their sign-in subject (e.g. provisioned by id).
    await db.insert(users).values({ id: ALICE.sub, email: ALICE.email, displayName: ALICE.name });
    const key = await seedKey(ALICE.sub, 'laptop', ['documents:read']);
    expect((await me(app, bearer(key.token))).status).toBe(200);

    const filter = encodeURIComponent('userName eq "alice@example.test"');
    const linked = (await scimJson(await app.request(`/scim/v2/Users?filter=${filter}`, { headers: SCIM }))).Resources[0];
    expect(linked.id).toBe('scim:older');
    await patch(app, linked.id, deactivateBody);

    expect((await me(app, bearer(key.token))).status).toBe(401);
    expect((await signIn(app)).status).toBe(403);
    await patch(app, linked.id, reactivateBody);
    expect((await signIn(app)).status).toBe(302);
  });

  it('a credential issued while disabled does not come back on reactivation', async () => {
    const app = await makeApp();
    await signIn(app);
    await patch(app, ALICE.sub, deactivateBody);
    // As if an in-flight request created it just after the deactivation.
    const late = await seedKey(ALICE.sub, 'late', ['documents:read']);
    expect((await me(app, bearer(late.token))).status).toBe(401);
    await patch(app, ALICE.sub, reactivateBody);
    expect((await me(app, bearer(late.token))).status).toBe(401);
  });

  it('an update that leaves the person active changes nothing', async () => {
    const app = await makeApp();
    const { cookie } = await signIn(app);
    const put = await app.request(`/scim/v2/Users/${ALICE.sub}`, {
      method: 'PUT',
      headers: SCIM,
      body: JSON.stringify({ userName: 'alice@example.test', active: true }),
    });
    expect(put.status).toBe(200);
    await patch(app, ALICE.sub, reactivateBody);
    expect((await me(app, { cookie: cookie! })).status).toBe(200);
  });

  it('reads active case-insensitively and from a schema-qualified path', async () => {
    const app = await makeApp();
    await signIn(app);
    const caps = await patch(app, ALICE.sub, { Operations: [{ op: 'replace', value: { Active: false } }] });
    expect((await scimJson(caps)).active).toBe(false);
    await patch(app, ALICE.sub, reactivateBody);
    const qualified = await patch(app, ALICE.sub, {
      Operations: [{ op: 'replace', path: 'urn:ietf:params:scim:schemas:core:2.0:User:active', value: false }],
    });
    expect((await scimJson(qualified)).active).toBe(false);
  });

  it('requires userName to be an email on create', async () => {
    const app = await makeApp();
    const res = await app.request('/scim/v2/Users', { method: 'POST', headers: SCIM, body: JSON.stringify({ userName: 'alice' }) });
    expect(res.status).toBe(400);
  });

  it('an adopted provisional row stays bound to its subject when the email changes', async () => {
    const created = await scimJson(
      await (await makeApp()).request('/scim/v2/Users', { method: 'POST', headers: SCIM, body: JSON.stringify({ userName: ALICE.email }) }),
    );
    await signIn(await makeApp());
    const renamed = await makeApp({ claims: { ...ALICE, email: 'alice.new@example.test' } });
    const { cookie } = await signIn(renamed);
    expect(((await (await me(renamed, { cookie: cookie! })).json()) as { id: string }).id).toBe(created.id);

    // A different subject later given the old address does not inherit it.
    const other = await makeApp({ claims: { sub: '00u-other', email: ALICE.email, name: 'Other' } });
    await db.update(users).set({ email: ALICE.email }).where(eq(users.id, created.id));
    const theirs = await signIn(other);
    expect(((await (await me(other, { cookie: theirs.cookie! })).json()) as { id: string }).id).toBe('00u-other');
  });

  it('signs in to the row bound to the subject even when another provisional row shares the email', async () => {
    const created = await scimJson(
      await (await makeApp()).request('/scim/v2/Users', { method: 'POST', headers: SCIM, body: JSON.stringify({ userName: ALICE.email }) }),
    );
    await signIn(await makeApp());
    await db.insert(users).values({ id: 'scim:later', email: ALICE.email, displayName: 'Alice' });
    const app = await makeApp();
    const { cookie } = await signIn(app);
    expect(((await (await me(app, { cookie: cookie! })).json()) as { id: string }).id).toBe(created.id);
  });
});

