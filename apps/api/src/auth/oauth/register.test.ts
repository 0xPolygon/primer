import { deleteOAuthClients } from '@primer/db/testing';
import { Hono } from 'hono';
import { describe, it, expect, beforeEach } from 'vitest';

import { getTestDatabase } from '../../testing/database.ts';
import { registerOAuthRegistrationRoute } from './register.ts';
import { withHostedPlatform } from './testlib.ts';

const db = getTestDatabase();

async function makeApp(): Promise<Hono> {
  const app = new Hono();
  registerOAuthRegistrationRoute(app, { db: getTestDatabase() });
  return app;
}

beforeEach(async () => {
  await deleteOAuthClients({ database: db });
});

describe('POST /oauth/register', () => {
  it('accepts a valid registration', async () => {
    const app = await makeApp();
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.client_id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(body.client_name).toBe('Claude');
    expect(body.token_endpoint_auth_method).toBe('none');
  });

  it('accepts a loopback callback and refuses an https one off the allow-list', async () => {
    const app = await makeApp();
    const register = (uri: string) => app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Agent', redirect_uris: [uri] }),
    });
    expect((await register('http://127.0.0.1:8123/cb')).status).toBe(201);
    const res = await register('https://agents.example.com/cb');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_redirect_uri');
  });

  describe('with a hosted platform configured', () => {
    withHostedPlatform();

    it('accepts an instance callback and refuses one mixed with another host', async () => {
      const app = await makeApp();
      const register = (uris: string[]) => app.request('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Agent', redirect_uris: uris }),
      });
      const instance = 'https://alice.agents.example.com/primer/callback';
      expect((await register([instance])).status).toBe(201);
      expect((await register(['https://agents.example.com/primer/callback'])).status).toBe(400);
      expect((await register([instance, 'https://evil.example.com/primer/callback'])).status).toBe(400);
    });
  });

  it('rejects a non-loopback http redirect_uri', async () => {
    const app = await makeApp();
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Rogue',
        redirect_uris: ['http://evil.example.com/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_redirect_uri');
  });

  it('rejects missing fields', async () => {
    const app = await makeApp();
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_client_metadata');
  });

  it('rejects a client requesting unsupported grant types', async () => {
    const app = await makeApp();
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'X',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        grant_types: ['urn:ietf:params:oauth:grant-type:device_code'],
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('invalid_client_metadata');
  });

  describe('refusals keep their RFC 7591 bodies', () => {
    const REQUIRED = {
      error: 'invalid_client_metadata',
      error_description: 'client_name and 1 to 10 redirect_uris required',
    };
    const post = (body: string) =>
      makeApp().then((app) =>
        app.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
      );

    it('answers a body that is not JSON', async () => {
      const res = await post('{not json');
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_client_metadata', error_description: 'body must be JSON' });
    });

    it('answers a JSON body that is not an object as missing metadata', async () => {
      for (const body of ['null', '[]', '"x"', '5']) {
        const res = await post(body);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(REQUIRED);
      }
    });

    it('answers a name that is not a string, or too many callbacks, as missing metadata', async () => {
      const uris = Array.from({ length: 11 }, (_, i) => `http://127.0.0.1:${8000 + i}/callback`);
      for (const body of [{}, { client_name: 5, redirect_uris: [uris[0]] }, { client_name: 'X', redirect_uris: uris }]) {
        const res = await post(JSON.stringify(body));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(REQUIRED);
      }
    });

    it('names the unsupported grant type', async () => {
      const res = await post(
        JSON.stringify({
          client_name: 'X',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          grant_types: ['implicit'],
        }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'invalid_client_metadata',
        error_description: 'grant_type not supported: implicit',
      });
    });

    it('drops entries that are not strings and defaults grant_types that is not an array', async () => {
      const res = await post(
        JSON.stringify({
          client_name: 'X',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback', 7],
          grant_types: 'password',
        }),
      );
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.redirect_uris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
      expect(body.grant_types).toEqual(['authorization_code', 'refresh_token']);
    });
  });
});
