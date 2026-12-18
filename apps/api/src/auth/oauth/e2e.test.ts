import { createHash, randomBytes } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';

import type {App} from './testlib.ts';

import { db } from '../../db/client.ts';
import { ISSUER, REDIRECT_URI, consent, register, seedSession, token, withApp  } from './testlib.ts';

async function authCodeFlow(
  app: App,
  input: { sid: string; clientId: string; scope: string; resource?: string; ticked: string[] },
) {
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 's',
    scope: input.scope,
    ...(input.resource ? { resource: input.resource } : {}),
  });
  const page = await app.request(`/oauth/authorize?${params}`, { headers: { cookie: `primer_sid=${input.sid}` } });
  const res =
    page.status === 302
      ? page
      : await consent(app, page, input.sid, '/oauth/consent', [
          ['decision', 'allow'],
          ['label', 'Claude'],
          ...input.ticked.map((b): [string, string] => ['scope', b]),
        ]);
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
  return token(app, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: input.clientId,
    ...(input.resource ? { resource: input.resource } : {}),
  });
}

const claudeClient = (app: App) =>
  register(app, { client_name: 'Claude', redirect_uris: [REDIRECT_URI], grant_types: ['authorization_code', 'refresh_token'] });

async function mcp(app: App, bearer: string, method: string, params?: unknown) {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  const json = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data:'))!.slice(5);
  return JSON.parse(json) as { result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } };
}

describe('OAuth end to end', () => {
  it('claude.ai connector: register, consent, exchange, MCP, scope limits', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await claudeClient(app);
      const res = await authCodeFlow(app, {
        sid,
        clientId,
        scope: 'primer',
        resource: `${ISSUER}/mcp`,
        ticked: ['read', 'write', 'share'],
      });
      expect(res.status).toBe(200);
      const tokens = (await res.json()) as { access_token: string; refresh_token: string; scope: string };
      expect(tokens.scope).toBe('read write share');

      const listed = await mcp(app, tokens.access_token, 'tools/list');
      expect(listed.result.tools!.map((t) => t.name)).toContain('primer_create_document');

      const created = await mcp(app, tokens.access_token, 'tools/call', {
        name: 'primer_create_document',
        arguments: { title: 'From Claude', content: '<p>hi</p>', format: 'html' },
      });
      expect(created.result.isError, created.result.content?.[0]?.text).toBeFalsy();
      const { documentId } = JSON.parse(created.result.content![0].text) as { documentId: string };

      // An /mcp token works on REST too: one Primer audience.
      const me = await app.request('/api/me', { headers: { authorization: `Bearer ${tokens.access_token}` } });
      expect(me.status).toBe(200);

      // Private by default; `share` (in the default bundles) may ask for org.
      const visibilityOf = async (id: string) =>
        ((await (
          await app.request(`/api/documents/${id}`, { headers: { authorization: `Bearer ${tokens.access_token}` } })
        ).json()) as { document: { visibility: string } }).document.visibility;
      expect(await visibilityOf(documentId)).toBe('private');
      const shared = await mcp(app, tokens.access_token, 'tools/call', {
        name: 'primer_create_document',
        arguments: { title: 'For the org', content: '<p>hi</p>', format: 'html', visibility: 'org' },
      });
      expect(shared.result.isError, shared.result.content?.[0]?.text).toBeFalsy();
      expect(await visibilityOf((JSON.parse(shared.result.content![0].text) as { documentId: string }).documentId)).toBe('org');

      // The default bundles do not include delete.
      const del = await app.request(`/api/documents/${documentId}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      expect(del.status).toBe(403);
      expect(del.headers.get('www-authenticate')).toBe('Bearer error="insufficient_scope", scope="delete"');
      expect(((await del.json()) as { error: string }).error).toBe('insufficient_scope');
    });
  });

  it('refresh never widens, and a wider approval replaces the grant', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await claudeClient(app);
      const first = (await (await authCodeFlow(app, { sid, clientId, scope: 'read', ticked: ['read'] })).json()) as {
        refresh_token: string;
      };
      const refreshed = await token(app, { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: clientId });
      expect(refreshed.status).toBe(200);
      const next = (await refreshed.json()) as { scope: string; refresh_token: string };
      expect(next.scope).toBe('read');

      const [before] = (await db.execute(sql`SELECT id FROM oauth_consents`)) as unknown as { id: string }[];
      const wider = await authCodeFlow(app, { sid, clientId, scope: 'read write', ticked: ['read', 'write'] });
      expect(((await wider.json()) as { scope: string }).scope).toBe('read write');
      const [after] = (await db.execute(sql`SELECT id FROM oauth_consents`)) as unknown as { id: string }[];
      expect(after.id).not.toBe(before.id);

      const stale = await token(app, { grant_type: 'refresh_token', refresh_token: next.refresh_token, client_id: clientId });
      expect(stale.status).toBe(400);
      expect(((await stale.json()) as { error: string }).error).toBe('invalid_grant');
    });
  });

  it('refresh reuse revokes the grant', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await claudeClient(app);
      const first = (await (await authCodeFlow(app, { sid, clientId, scope: 'primer', ticked: ['read'] })).json()) as {
        refresh_token: string;
      };
      const rotated = await token(app, { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: clientId });
      const live = ((await rotated.json()) as { access_token: string }).access_token;
      const me = () => app.request('/api/me', { headers: { authorization: `Bearer ${live}` } });
      expect((await me()).status).toBe(200);

      const replay = await token(app, { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: clientId });
      expect(replay.status).toBe(400);
      expect((await me()).status).toBe(401);
    });
  });

  it('a retry from a logged-out login does not sign out its siblings', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await claudeClient(app);
      const login = async () =>
        (await (await authCodeFlow(app, { sid, clientId, scope: 'primer', ticked: ['read'] })).json()) as {
          access_token: string;
          refresh_token: string;
        };
      const a = await login();
      const b = await login();
      const rotated = (await (
        await token(app, { grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: clientId })
      ).json()) as { refresh_token: string };
      const revoked = await app.request('/oauth/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rotated.refresh_token }).toString(),
      });
      expect(revoked.status).toBe(200);

      const retry = await token(app, { grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: clientId });
      expect(retry.status).toBe(400);
      expect((await app.request('/api/me', { headers: { authorization: `Bearer ${b.access_token}` } })).status).toBe(200);
    });
  });

  it('stdio MCP server: fixed client, loopback callback on any port, consent every time', async () => {
    const { sid } = await seedSession();
    // Migration 0015 seeds it; other tests may have cleared the table.
    await db.execute(sql`
      INSERT INTO oauth_clients (id, client_id, client_name, redirect_uris, grant_types)
      VALUES (gen_random_uuid(), 'primer-mcp', 'Primer MCP', '["http://127.0.0.1/callback"]', '["authorization_code","refresh_token"]')
      ON CONFLICT (client_id) DO NOTHING`);
    await withApp(async (app) => {
      const redirect = 'http://127.0.0.1:49321/callback';
      for (let i = 0; i < 2; i++) {
        const verifier = randomBytes(32).toString('base64url');
        const params = new URLSearchParams({
          client_id: 'primer-mcp',
          redirect_uri: redirect,
          response_type: 'code',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          state: 's',
          scope: 'read write share',
          resource: `${ISSUER}/mcp`,
        });
        const page = await app.request(`/oauth/authorize?${params}`, { headers: { cookie: `primer_sid=${sid}` } });
        expect(page.status).toBe(200); // never skipped, even with a grant
        // Unverified: step 1 (started it myself), then step 2 (permissions).
        const permissions = await consent(app, page, sid, '/oauth/consent/confirm', [['started_here', 'on']]);
        const res = await consent(app, permissions, sid, '/oauth/consent', [['decision', 'allow'], ['scope', 'read']]);
        const loc = new URL(res.headers.get('location')!);
        expect(loc.origin + loc.pathname).toBe(redirect);
        const issued = await token(app, {
          grant_type: 'authorization_code',
          code: loc.searchParams.get('code')!,
          code_verifier: verifier,
          redirect_uri: redirect,
          client_id: 'primer-mcp',
        });
        expect(issued.status).toBe(200);
      }
    });
  });

  it('resource outside Primer is refused', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await claudeClient(app);
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
        state: 's',
        scope: 'primer',
        resource: 'https://evil.test',
      });
      const res = await app.request(`/oauth/authorize?${params}`, { headers: { cookie: `primer_sid=${sid}` } });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('invalid_target');
    });
  });

  it('audience fixed on refresh', async () => {
    const { sid } = await seedSession();
    await withApp(async (app) => {
      const clientId = await claudeClient(app);
      const res = await authCodeFlow(app, { sid, clientId, scope: 'read', resource: `${ISSUER}/mcp`, ticked: ['read'] });
      const { refresh_token } = (await res.json()) as { refresh_token: string };
      const moved = await token(app, { grant_type: 'refresh_token', refresh_token, client_id: clientId, resource: ISSUER });
      expect(moved.status).toBe(400);
      expect(((await moved.json()) as { error: string }).error).toBe('invalid_target');
      const same = await token(app, {
        grant_type: 'refresh_token',
        refresh_token,
        client_id: clientId,
        resource: `${ISSUER}/mcp`,
      });
      expect(same.status).toBe(200);
    });
  });
});
