import { beforeEach, describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { _resetRateLimiterForTests } from '../../lib/rateLimiter.ts';
import { listGrants, revokeGrant } from './grants.ts';
import { DEVICE_CODE_GRANT } from './token.ts';
import { DEVICE_CODE_WARNING } from './device.ts';
import { FORM, ISSUER, REDIRECT_URI, consent, register, seedSession, token, withApp, type App } from './testlib.ts';

const deviceClient = (app: App) =>
  register(app, {
    client_name: 'Primer CLI',
    grant_types: [DEVICE_CODE_GRANT, 'refresh_token'],
    token_endpoint_auth_method: 'none',
    redirect_uris: ['http://127.0.0.1/callback'],
  });

async function authorizeDevice(app: App, clientId: string, scope: string) {
  const res = await app.request('/oauth/device_authorization', {
    method: 'POST',
    headers: FORM,
    body: new URLSearchParams({ client_id: clientId, scope, resource: `${ISSUER}/mcp`, client_label: 'my-host' }).toString(),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in: number;
    interval: number;
  };
}

const poll = (app: App, clientId: string, deviceCode: string) =>
  token(app, { grant_type: DEVICE_CODE_GRANT, device_code: deviceCode, client_id: clientId, resource: `${ISSUER}/mcp` });

const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

/** The person types the code on the entry page; the consent page comes back. */
const enterCode = (app: App, sid: string, userCode: string) =>
  app.request('/oauth/device/code', {
    method: 'POST',
    headers: { ...FORM, cookie: `primer_sid=${sid}` },
    body: new URLSearchParams({ user_code: userCode }).toString(),
  });

/** Lets the next poll through the interval without sleeping. */
const unthrottle = (deviceCode: string) =>
  db.execute(sql`UPDATE device_authorizations SET last_polled_at = NULL
                 WHERE device_code_hash = encode(sha256(convert_to(${deviceCode}, 'UTF8')), 'hex')`);

describe('OAuth device grant', () => {
  beforeEach(() => _resetRateLimiterForTests());

  it('device grant end to end', async () => {
    const { userId, sid, email } = await seedSession();
    await withApp(async (app) => {
      const clientId = await deviceClient(app);
      const auth = await authorizeDevice(app, clientId, 'read write');
      expect(auth.verification_uri).toBe(`${ISSUER}/oauth/device`);
      expect(auth.verification_uri_complete).toBeUndefined();
      expect(auth.interval).toBe(5);
      expect(auth.expires_in).toBe(600);

      expect(await errorOf(await poll(app, clientId, auth.device_code))).toBe('authorization_pending');
      expect(await errorOf(await poll(app, clientId, auth.device_code))).toBe('slow_down');

      // The old flow cannot redeem or approve this device code.
      const legacy = await app.request('/api/device/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceCode: auth.device_code }),
      });
      expect(await errorOf(legacy)).toBe('invalid_grant');

      // The entry page warns before the code box and ignores a code in the link.
      const entry = await (await app.request(`/oauth/device?user_code=${auth.user_code}`, {
        headers: { cookie: `primer_sid=${sid}` },
      })).text();
      expect(entry).toContain(DEVICE_CODE_WARNING);
      expect(entry.indexOf(DEVICE_CODE_WARNING)).toBeLessThan(entry.indexOf('name="user_code"'));
      expect(entry).not.toContain(auth.user_code);
      expect(entry).not.toContain('name="csrf"');

      const page = await enterCode(app, sid, auth.user_code.toLowerCase().replace('-', ''));
      const html = await page.clone().text();
      expect(html).toContain(email);
      expect(html).toContain('not verified');
      expect(html).toContain('my-host');
      expect(html).toMatch(/IP address <strong>[^<]+<\/strong>/);
      // Allow is disabled until the person confirms they started this.
      expect(html).toMatch(/name="started_here" value="on"/);
      expect(html).toMatch(/id="allow"[^>]* disabled>/);
      // The approval page is the consent page: every scope, the switch, a name.
      expect(html).toMatch(/name="scope" value="delete">/);
      expect(html).toContain('name="full_access"');
      // Without the confirmation the server refuses, whatever the form says.
      const unconfirmed = await consent(app, page.clone(), sid, '/oauth/device/consent', [
        ['decision', 'allow'],
        ['scope', 'read'],
      ]);
      expect(unconfirmed.status).toBe(400);
      const approved = await consent(app, await enterCode(app, sid, auth.user_code), sid, '/oauth/device/consent', [
        ['decision', 'allow'],
        ['started_here', 'on'],
        ['scope', 'read'],
        ['scope', 'write'],
        ['label', 'laptop'],
      ]);
      expect(approved.status).toBe(200);

      await unthrottle(auth.device_code);
      const issued = await poll(app, clientId, auth.device_code);
      expect(issued.status).toBe(200);
      const tokens = (await issued.json()) as { access_token: string; refresh_token: string; scope: string; expires_in: number };
      expect(tokens.scope).toBe('read write');
      expect(tokens.expires_in).toBe(3600);
      const me = await app.request('/api/me', { headers: { authorization: `Bearer ${tokens.access_token}` } });
      expect(me.status).toBe(200);

      await unthrottle(auth.device_code);
      expect(await errorOf(await poll(app, clientId, auth.device_code))).toBe('invalid_grant');
      const otherClient = await deviceClient(app);
      expect(await errorOf(await poll(app, otherClient, auth.device_code))).toBe('invalid_client');

      const grants = await listGrants(userId);
      expect(grants.map((g) => g.label)).toEqual(['laptop']);

      const refreshed = await token(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
      expect(refreshed.status).toBe(200);
      const next = (await refreshed.json()) as { refresh_token: string };
      expect(await revokeGrant(userId, grants[0].id)).toBe(true);
      const afterRevoke = await token(app, { grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: clientId });
      expect(await errorOf(afterRevoke)).toBe('invalid_grant');
    });
  });

  it('user-code attempts are rate-limited per person', async () => {
    const { sid } = await seedSession();
    const other = await seedSession();
    const statuses: number[] = [];
    await withApp(async (app) => {
      for (let i = 0; i < 6; i++) {
        const res = await enterCode(app, sid, `ZZZZ-ZZZ${i}`);
        statuses.push(res.status);
      }
      const someoneElse = await enterCode(app, other.sid, 'ZZZZ-ZZZZ');
      expect(someoneElse.status).toBe(404);
    });
    expect(statuses).toEqual([404, 404, 404, 404, 404, 429]);
  });

  it('Primer-Agent is refused on consent and device approval, and approves nothing', async () => {
    const { sid } = await seedSession();
    const agent = { 'primer-agent': 'researcher; label="Researcher"' };
    await withApp(async (app) => {
      const csrfOf = async (page: Response) => /name="csrf" value="([^"]+)"/.exec(await page.text())![1];
      const post = (path: string, csrf: string, fields: [string, string][], extra: Record<string, string> = {}) =>
        app.request(path, {
          method: 'POST',
          headers: { ...FORM, cookie: `primer_sid=${sid}`, ...extra },
          body: new URLSearchParams([['csrf', csrf], ['decision', 'allow'], ['scope', 'read'], ...fields]).toString(),
        });

      // OAuth consent: refused with the header; the same form then still works.
      const clientId = await register(app, { client_name: 'Claude', redirect_uris: [REDIRECT_URI] });
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: 'x'.repeat(43),
        code_challenge_method: 'S256',
        state: 's',
        scope: 'read',
      });
      const authorizePage = await app.request(`/oauth/authorize?${params}`, { headers: { cookie: `primer_sid=${sid}` } });
      const consentCsrf = await csrfOf(authorizePage);
      const refused = await post('/oauth/consent', consentCsrf, [['label', 'Claude']], agent);
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_agent_header');
      expect(new URL((await post('/oauth/consent', consentCsrf, [['label', 'Claude']])).headers.get('location')!).searchParams.get('code')).toBeTruthy();

      // OAuth device approval.
      const deviceClientId = await deviceClient(app);
      const auth = await authorizeDevice(app, deviceClientId, 'read');
      const devicePage = await enterCode(app, sid, auth.user_code);
      const deviceRefused = await post('/oauth/device/consent', await csrfOf(devicePage), [['label', 'laptop'], ['started_here', 'on']], agent);
      expect(await errorOf(deviceRefused)).toBe('invalid_agent_header');
      await unthrottle(auth.device_code);
      expect(await errorOf(await poll(app, deviceClientId, auth.device_code))).toBe('authorization_pending');

      // Legacy device approval (session-only JSON route).
      const legacy = (await (await app.request('/api/device/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })).json()) as { userCode: string; deviceCode: string };
      const legacyRefused = await app.request('/api/device/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ISSUER, cookie: `primer_sid=${sid}`, ...agent },
        body: JSON.stringify({ userCode: legacy.userCode }),
      });
      expect(await errorOf(legacyRefused)).toBe('invalid_agent_header');
      const [row] = (await db.execute(
        sql`SELECT status FROM device_authorizations WHERE user_code = ${legacy.userCode}`,
      )) as unknown as { status: string }[];
      expect(row.status).toBe('pending');
    });
  });

  it('a stale second approval tab leaves the first approval intact', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await deviceClient(app);
      const auth = await authorizeDevice(app, clientId, 'read write');
      const open = () => enterCode(app, sid, auth.user_code);
      const [first, second] = [await open(), await open()];
      const ok: [string, string] = ['started_here', 'on'];
      expect((await consent(app, first, sid, '/oauth/device/consent', [['decision', 'allow'], ok, ['scope', 'read']])).status).toBe(200);
      const stale = await consent(app, second, sid, '/oauth/device/consent', [['decision', 'allow'], ok, ['scope', 'read'], ['scope', 'write']]);
      expect(stale.status).toBe(400);
      await unthrottle(auth.device_code);
      const res = await poll(app, clientId, auth.device_code);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { scope: string }).scope).toBe('read');
    });
  });
});
