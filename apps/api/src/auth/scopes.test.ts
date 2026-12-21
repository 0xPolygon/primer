import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deleteApiTokens, seedUserRows } from '@primer/db/testing';
import { describe, it, expect, beforeEach } from 'vitest';

import type { ApiTokenScope, CreateTokenResponse } from '@polygonlabs/primer-api-types';

import {
  API_TOKEN_SCOPES,
  CONSENT_SCOPES,
  FULL_ACCESS,
  SCOPE_BUNDLES,
  expandConsent,
} from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { TOOL_NAMES, TOOL_SCOPES, toolsForScopes } from '../mcp/tools.ts';
import { PUBLIC_PATHS } from '../middleware/auth.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { mintServiceAccountToken } from '../routes/serviceAccounts.testlib.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { bearer as bearerHeaders, seedKey } from '../test/credentials.ts';
import { asUser, asUserJson } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';
import { composeResolvers, makeBearerResolver } from './bearer.ts';
import { mockMultiResolver } from './resolver.ts';
import { SESSION_ONLY, ROUTE_SCOPES, findScopedRoute, parseStoredScopes } from './scopes.ts';

const db = getTestDatabase();

const ADMIN_ID = 'admin-user';
const ADMIN_EMAIL = `${ADMIN_ID}@polygon.technology`;
const HUMAN_ID = 'human-1';
const SERVICE_ACCOUNT_ID = 'service-claude';

type App = ReturnType<typeof createApp>;

async function withApp<T>(fn: (app: App) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-scopes-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), mockMultiResolver),
      // authBaseUrl doubles as the OAuth issuer, which gates /mcp registration.
      authBaseUrl: 'http://localhost:5173',
      adminEmails: [ADMIN_EMAIL],
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A scoped token for the seeded Claude service account. */
async function mintServiceToken(app: App, scopes: ApiTokenScope[]): Promise<CreateTokenResponse> {
  return mintServiceAccountToken(app, ADMIN_ID, SERVICE_ACCOUNT_ID, scopes, 'scoped');
}

/** A personal key holding all five bundles. */
async function mintUnrestrictedToken(app: App): Promise<CreateTokenResponse> {
  const res = await app.request('/api/tokens', {
    method: 'POST',
    headers: asUserJson(ADMIN_ID),
    body: JSON.stringify({ name: 'unrestricted', scopes: ['read', 'write', 'share', 'share_external', 'delete'] }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as CreateTokenResponse;
}

function bearer(token: string, json = true): Record<string, string> {
  return json
    ? { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    : { authorization: `Bearer ${token}` };
}

async function upload(app: App, token: string): Promise<{ status: number; documentId?: string }> {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>hi</p></body></html>'], { type: 'text/html' }), 'a.html');
  fd.append('title', 'Scoped upload');
  const res = await app.request('/api/upload', { method: 'POST', headers: bearer(token, false), body: fd });
  if (!res.ok) return { status: res.status };
  return { status: res.status, documentId: ((await res.json()) as { documentId: string }).documentId };
}

async function mcpToolsList(app: App, token: string): Promise<string[]> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: { ...bearer(token), accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(res.status).toBe(200);
  const dataLine = (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).pop()!;
  const rpc = JSON.parse(dataLine.slice('data: '.length)) as { result: { tools: { name: string }[] } };
  return rpc.result.tools.map((t) => t.name).sort();
}

beforeEach(async () => {
  await deleteApiTokens({ database: db });
  await seedUserRows({ database: db, rows: [
      // The Claude service account, as migrations 0011 and 0015 seed it.
      {
        id: SERVICE_ACCOUNT_ID,
        email: 'claude-service@polygon.technology',
        displayName: 'Claude',
        isServiceAccount: true,
      },
      { id: ADMIN_ID, email: ADMIN_EMAIL, displayName: ADMIN_ID },
      { id: HUMAN_ID, email: `${HUMAN_ID}@polygon.technology`, displayName: 'Human' },
    ], onConflict: 'ignore' });
});

describe('route scope table', () => {
  // Routes a bearer never reaches through the scope check: the auth
  // middleware skips them, or they are dev/mock-only.
  function isPublicOrDev(path: string): boolean {
    return (
      PUBLIC_PATHS.has(path) ||
      path.startsWith('/api/share/') ||
      path.startsWith('/share/') ||
      path.startsWith('/.well-known/') ||
      path.startsWith('/companion/') ||
      path.startsWith('/dev/') ||
      path === '/api/health' ||
      path === '/auth/mock'
    );
  }

  it('classifies every registered route as scoped or session-only, never both', async () => {
    await withApp(async (app) => {
      const registered = app.routes
        .filter((r) => r.method !== 'ALL')
        .filter((r) => !isPublicOrDev(r.path))
        .map((r) => `${r.method} ${r.path}`);
      const scoped = ROUTE_SCOPES.map((r) => `${r.method} ${r.path}`);
      const sessionOnly = SESSION_ONLY.map((r) => `${r.method} ${r.path}`);
      expect(scoped.filter((r) => sessionOnly.includes(r))).toEqual([]);
      const classified = new Set([...scoped, ...sessionOnly]);

      const unclassified = registered.filter((r) => !classified.has(r));
      expect(unclassified).toEqual([]);

      // And no table entry is stale (typo or removed route).
      const registeredSet = new Set(registered);
      const stale = [...classified].filter((r) => !registeredSet.has(r));
      expect(stale).toEqual([]);
    });
  });

  it('matches concrete paths to their pattern, exactly', () => {
    expect(findScopedRoute('GET', '/api/users/lookup')?.scope).toBe('users:read');
    expect(findScopedRoute('GET', '/api/documents/abc/collaborators')?.scope).toBe('collaborators:manage');
    expect(findScopedRoute('HEAD', '/api/documents/abc')?.scope).toBe('documents:read');
    expect(findScopedRoute('DELETE', '/api/documents/abc')?.scope).toBe('documents:delete');
    expect(findScopedRoute('PUT', '/api/documents/abc/folder')?.scope).toBe('folders:write');
    expect(findScopedRoute('GET', '/api/authorizations')).toBeUndefined();
    expect(findScopedRoute('GET', '/api/documents/abc/collaborators/extra/segment')).toBeUndefined();
    expect(findScopedRoute('GET', '/api/documents/../tokens')).toBeUndefined();
  });

  it('gives every MCP tool the same scope as its REST equivalent', () => {
    expect(toolsForScopes(null)).toEqual([...TOOL_NAMES]);
    expect(toolsForScopes([])).toEqual(['primer_whoami']);
    expect(toolsForScopes(['documents:write'])).toEqual([
      'primer_whoami',
      'primer_create_document',
      'primer_add_version',
    ]);
    expect(toolsForScopes(['comments:write'])).toEqual(['primer_whoami', 'primer_create_thread']);
  });
});

describe('scope bundles', () => {
  it('partition the fine scopes', () => {
    const members = CONSENT_SCOPES.flatMap((b) => SCOPE_BUNDLES[b]);
    expect([...members].sort()).toEqual([...API_TOKEN_SCOPES].sort());
    expect(new Set(members).size).toBe(members.length);
  });

  it('are exactly the five consent scopes, with folders under write', () => {
    expect([...CONSENT_SCOPES]).toEqual(['read', 'write', 'share', 'share_external', 'delete']);
    expect(SCOPE_BUNDLES.write).toContain('folders:write');
  });

  it("expand the connector's 'primer' scope to read + write + share", () => {
    expect(expandConsent('primer')!.sort()).toEqual(
      [
        'collaborators:manage',
        'comments:write',
        'documents:create_org',
        'documents:publish',
        'documents:read',
        'documents:write',
        'events:write',
        'folders:write',
        'users:read',
      ].sort(),
    );
    expect(expandConsent('read bogus')).toBeNull();
  });

  it('give every MCP tool a scope decision', () => {
    for (const name of TOOL_NAMES) expect(TOOL_SCOPES[name]).not.toBeUndefined();
  });
});

describe('parseStoredScopes', () => {
  it('keeps recognised scopes in canonical order and drops the rest', () => {
    expect(parseStoredScopes(['users:read', 'documents:read', 'users:read', 'decide'])).toEqual([
      'documents:read',
      'users:read',
    ]);
  });

  it.each([[null], [[]], [['bogus']], ['documents:read']])('reads %j as nothing, which the resolvers refuse', (raw) => {
    expect(parseStoredScopes(raw)).toEqual([]);
  });
});

describe('minting scoped tokens', () => {
  it('stores and returns scopes; rejects invalid ones with invalid_scopes', async () => {
    await withApp(async (app) => {
      const { summary } = await mintServiceToken(app, ['users:read', 'documents:read']);
      expect(summary.scopes).toEqual(['documents:read', 'users:read']);

      const unrestricted = await mintUnrestrictedToken(app);
      expect(unrestricted.summary.scopes).toEqual([...FULL_ACCESS]);

      const unscopedService = await app.request(`/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens`, {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'no-scopes' }),
      });
      expect(unscopedService.status).toBe(400);
      expect(((await unscopedService.json()) as { error: string }).error).toBe('scopes_required');

      const list = await app.request('/api/service-accounts', { headers: asUserJson(ADMIN_ID) });
      const { serviceAccounts } = (await list.json()) as {
        serviceAccounts: { id: string; tokens: { id: string; scopes: unknown }[] }[];
      };
      const tokens = serviceAccounts.find((a) => a.id === SERVICE_ACCOUNT_ID)?.tokens ?? [];
      expect(tokens.find((t) => t.id === summary.id)?.scopes).toEqual(['documents:read', 'users:read']);

      for (const path of [`/api/service-accounts/${SERVICE_ACCOUNT_ID}/tokens`, '/api/tokens']) {
        const bad = await app.request(path, {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body: JSON.stringify({ name: 'bad', scopes: ['admin'] }),
        });
        expect(bad.status).toBe(400);
        expect(((await bad.json()) as { error: string }).error).toBe('invalid_scopes');
      }
    });
  });
});

describe('enforcing scopes', () => {
  it('lets a scoped token do exactly what its scopes grant', async () => {
    await withApp(async (app) => {
      const { token } = await mintServiceToken(app, ['documents:write', 'collaborators:manage', 'users:read']);

      const up = await upload(app, token);
      expect(up.status).toBe(200);
      const docId = up.documentId!;

      const who = await app.request('/api/me', { headers: bearer(token) });
      expect(who.status).toBe(200);

      const lookup = await app.request(`/api/users/lookup?email=${HUMAN_ID}@polygon.technology`, {
        headers: bearer(token),
      });
      expect(lookup.status).toBe(200);

      const add = await app.request(`/api/documents/${docId}/collaborators`, {
        method: 'POST',
        headers: bearer(token),
        body: JSON.stringify({ userId: HUMAN_ID, role: 'editor' }),
      });
      expect(add.status).toBe(201);

      const rename = await app.request(`/api/documents/${docId}`, {
        method: 'PATCH',
        headers: bearer(token),
        body: JSON.stringify({ title: 'Renamed' }),
      });
      expect(rename.status).toBe(200);

      const denied: [string, string, unknown?][] = [
        ['GET', `/api/documents/${docId}`], // lacks documents:read
        ['PATCH', `/api/documents/${docId}`, { visibility: 'org' }], // only narrowing is grantable
        ['DELETE', `/api/documents/${docId}`],
        ['POST', `/api/documents/${docId}/external-share`, {}],
        ['PUT', `/api/documents/${docId}/folder`, { folderId: null }], // lacks folders:write
        ['GET', '/api/tokens'],
      ];
      for (const [method, path, body] of denied) {
        const res = await app.request(path, {
          method,
          headers: bearer(token),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
        const sessionOnly = path.startsWith('/api/tokens');
        expect(((await res.json()) as { error: string }).error).toBe(sessionOnly ? 'session_required' : 'insufficient_scope');
      }

      // A bearer revokes only itself; other credentials look absent.
      const other = await app.request('/api/tokens/00000000-0000-0000-0000-000000000000', {
        method: 'DELETE',
        headers: bearer(token),
      });
      expect(other.status).toBe(404);
    });
  });

  it('lets a key with every scope do what the person can, and leaves browser sessions as they were', async () => {
    await withApp(async (app) => {
      const { token } = await mintUnrestrictedToken(app);
      const up = await upload(app, token);
      expect(up.status).toBe(200);
      const share = await app.request(`/api/documents/${up.documentId}/external-share`, {
        method: 'POST',
        headers: bearer(token),
        body: '{}',
      });
      expect(share.status).toBe(201);

      const tokens = await app.request('/api/tokens', { headers: asUserJson(ADMIN_ID) });
      expect(tokens.status).toBe(200);
    });
  });

  it('only registers the MCP tools a scoped token may use', async () => {
    await withApp(async (app) => {
      const readOnly = await mintServiceToken(app, ['documents:read']);
      const tools = await mcpToolsList(app, readOnly.token);
      expect(tools).toContain('primer_get_document');
      expect(tools).not.toContain('primer_create_document');
      expect(tools).not.toContain('primer_add_version');
      expect(tools).not.toContain('primer_send_events');

      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { ...bearer(readOnly.token), accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'primer_create_document', arguments: { title: 't', content: '<p>x</p>', format: 'html' } },
        }),
      });
      const text = await res.text();
      expect(text).not.toContain('documentId');

      const unrestricted = await mintUnrestrictedToken(app);
      expect(await mcpToolsList(app, unrestricted.token)).toEqual([...TOOL_NAMES].sort());
    });
  });
});

async function uploadAs(app: App, userId: string): Promise<string> {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>hi</p></body></html>'], { type: 'text/html' }), 'a.html');
  fd.append('title', 'Human upload');
  const res = await app.request('/api/upload', { method: 'POST', headers: asUser(userId), body: fd });
  expect(res.status).toBe(200);
  return ((await res.json()) as { documentId: string }).documentId;
}

async function addCollaborator(app: App, ownerId: string, docId: string, userId: string, role: string): Promise<void> {
  const res = await app.request(`/api/documents/${docId}/collaborators`, {
    method: 'POST',
    headers: asUserJson(ownerId),
    body: JSON.stringify({ userId, role }),
  });
  expect(res.status).toBe(201);
}

async function setVisibility(app: App, token: string, docId: string, visibility: string): Promise<Response> {
  return app.request(`/api/documents/${docId}`, {
    method: 'PATCH',
    headers: bearer(token),
    body: JSON.stringify({ visibility }),
  });
}

async function sendEvents(app: App, token: string, docId: string): Promise<Response> {
  return app.request(`/api/documents/${docId}/events`, {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({ events: [{ namespace: 'padd', type: 'export', payload: {}, audience: 'artifact' }] }),
  });
}

/** Calls an MCP tool; returns the JSON-RPC result (or error) as text. */
async function mcpCall(app: App, token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: { ...bearer(token), accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  return (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).pop()!;
}

describe('visibility with a scoped token', () => {
  it('may narrow a document it can manage to private, but never widen it to org', async () => {
    await withApp(async (app) => {
      const { token } = await mintServiceToken(app, ['documents:read', 'documents:write']);
      const docId = (await upload(app, token)).documentId!;

      const narrow = await setVisibility(app, token, docId, 'private');
      expect(narrow.status).toBe(200);
      expect(((await narrow.json()) as { visibility: string }).visibility).toBe('private');
      // An org member who isn't a collaborator can no longer see it.
      const asHuman = await app.request(`/api/documents/${docId}`, { headers: asUser(HUMAN_ID) });
      expect(asHuman.status).toBe(404);

      const widen = await setVisibility(app, token, docId, 'org');
      expect(widen.status).toBe(403);
      expect(((await widen.json()) as { error: string }).error).toBe('insufficient_scope');
      const after = await app.request(`/api/documents/${docId}`, { headers: bearer(token) });
      expect(((await after.json()) as { document: { visibility: string } }).document.visibility).toBe('private');
    });
  });

  it('still needs the user to manage the document', async () => {
    await withApp(async (app) => {
      const docId = await uploadAs(app, HUMAN_ID);
      await addCollaborator(app, HUMAN_ID, docId, SERVICE_ACCOUNT_ID, 'editor');
      const { token } = await mintServiceToken(app, ['documents:write']);

      const res = await setVisibility(app, token, docId, 'private');
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('forbidden');
    });
  });
});

describe('a scope only narrows the document role', () => {
  it('denies events:write to a user who is only an org reader', async () => {
    await withApp(async (app) => {
      const docId = await uploadAs(app, HUMAN_ID);
      const { token } = await mintServiceToken(app, ['documents:read', 'events:write']);

      const rest = await sendEvents(app, token, docId);
      expect(rest.status).toBe(403);
      expect(((await rest.json()) as { error: string }).error).toBe('forbidden');

      const mcp = await mcpCall(app, token, 'primer_send_events', {
        documentId: docId,
        events: [{ namespace: 'padd', type: 'export', payload: {}, audience: 'artifact' }],
      });
      expect(mcp).toContain('forbidden');
      expect(mcp).not.toContain('"inserted"');
    });
  });

  it('denies an editor whose token lacks events:write', async () => {
    await withApp(async (app) => {
      const docId = await uploadAs(app, HUMAN_ID);
      await addCollaborator(app, HUMAN_ID, docId, SERVICE_ACCOUNT_ID, 'editor');
      const { token } = await mintServiceToken(app, ['documents:read', 'documents:write']);

      const rest = await sendEvents(app, token, docId);
      expect(rest.status).toBe(403);
      expect(((await rest.json()) as { error: string }).error).toBe('insufficient_scope');

      expect(await mcpToolsList(app, token)).not.toContain('primer_send_events');

      // The same editor with the scope gets through: the role allowed it all along.
      const scoped = await mintServiceToken(app, ['events:write']);
      expect((await sendEvents(app, scoped.token, docId)).status).toBe(201);
    });
  });
});

describe('session-only routes', () => {
  it('refuse a bearer holding every scope; a bearer deletes only its own token', async () => {
    await withApp(async (app) => {
      const key = await seedKey(ADMIN_ID, 'everything', FULL_ACCESS);
      for (const route of SESSION_ONLY) {
        const path = route.path.replace(/:[A-Za-z]+/g, '00000000-0000-0000-0000-000000000000');
        const res = await app.request(path, {
          method: route.method,
          headers: bearerHeaders(key.token),
          body: route.method === 'GET' ? undefined : '{}',
        });
        expect({ route, status: res.status }).toEqual({ route, status: 403 });
        expect(((await res.json()) as { error: string }).error).toBe('session_required');
      }

      const other = await app.request('/api/tokens/00000000-0000-0000-0000-000000000000', {
        method: 'DELETE',
        headers: bearerHeaders(key.token),
      });
      expect(other.status).toBe(404);
      const self = await app.request(`/api/tokens/${key.id}`, { method: 'DELETE', headers: bearerHeaders(key.token) });
      expect(self.status).toBe(200);
    });
  });
});
