import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { PrimerApiError } from './client.ts';
import { CLIENT_ID, resolveFreshToken, startLogin } from './login.ts';
import { loadToken, saveToken } from './tokenStore.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const BASE = 'http://localhost:3000';
const ISSUER = 'https://primer.example';

/** The Primer server: metadata and the token endpoint. The browser's
 *  redirect to the loopback listener uses the real fetch. */
function primer(token: () => Response = () => jsonResponse({ access_token: 'primer_at_abcdefgh', token_type: 'bearer', refresh_token: 'primer_rt_x', expires_in: 3600 })) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === `${BASE}/.well-known/oauth-authorization-server`) {
      return jsonResponse({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth/authorize`, token_endpoint: `${ISSUER}/oauth/token` });
    }
    if (url === `${ISSUER}/oauth/token`) return token();
    return new Response('Not Found', { status: 404 });
  });
}

describe('startLogin', () => {
  it('asks for a code over a loopback redirect, and redeems it with the PKCE verifier', async () => {
    const fetchImpl = primer();
    const login = await startLogin({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const auth = new URL(login.url);
    expect(auth.origin + auth.pathname).toBe(`${ISSUER}/oauth/authorize`);
    const q = auth.searchParams;
    expect(q.get('client_id')).toBe(CLIENT_ID);
    expect(q.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('resource')).toBe(`${ISSUER}/mcp`);

    // A stray request with the wrong state settles nothing.
    const stray = await fetch(`${q.get('redirect_uri')}?code=x&state=wrong`);
    expect(stray.status).toBe(400);

    const back = await fetch(`${q.get('redirect_uri')}?code=the-code&state=${q.get('state')}`);
    expect(back.status).toBe(200);
    const outcome = await login.outcome;
    expect(outcome).toMatchObject({ status: 'approved', tokens: { token: 'primer_at_abcdefgh', refreshToken: 'primer_rt_x', clientId: CLIENT_ID } });

    const [, init] = fetchImpl.mock.calls.find(([u]) => u === `${ISSUER}/oauth/token`)!;
    const form = new URLSearchParams(init!.body as string);
    expect(form.get('code')).toBe('the-code');
    expect(form.get('redirect_uri')).toBe(q.get('redirect_uri'));
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(q.get('code_challenge'));
    // The listener is closed once settled.
    await expect(fetch(`${q.get('redirect_uri')}?code=x&state=${q.get('state')}`)).rejects.toThrow();
  });

  it('a denial settles as denied', async () => {
    const login = await startLogin({ baseUrl: BASE, fetchImpl: primer() as unknown as typeof fetch });
    const q = new URL(login.url).searchParams;
    await fetch(`${q.get('redirect_uri')}?error=access_denied&state=${q.get('state')}`);
    expect(await login.outcome).toEqual({ status: 'denied' });
  });

  it('expires when nobody comes back', async () => {
    const login = await startLogin({ baseUrl: BASE, fetchImpl: primer() as unknown as typeof fetch, ttlMs: 20 });
    expect(await login.outcome).toEqual({ status: 'expired' });
  });

  it('a refused exchange settles as failed', async () => {
    const login = await startLogin({
      baseUrl: BASE,
      fetchImpl: primer(() => jsonResponse({ error: 'invalid_grant', error_description: 'code invalid' }, 400)) as unknown as typeof fetch,
    });
    const q = new URL(login.url).searchParams;
    await fetch(`${q.get('redirect_uri')}?code=c&state=${q.get('state')}`);
    expect(await login.outcome).toEqual({ status: 'failed', message: 'code invalid' });
  });

  it('a server without OAuth metadata is a clear error', async () => {
    const fetchImpl = vi.fn(async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const err = await startLogin({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch }).catch((e) => e);
    expect(err).toBeInstanceOf(PrimerApiError);
    expect((err as Error).message).toMatch(/PRIMER_API_TOKEN/);
  });
});

describe('refresh', () => {
  it('two concurrent callers refresh once', async () => {
    const storePath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'primer-rf-')), 'tokens.json');
    await saveToken(
      {
        baseUrl: BASE, token: 'old', prefix: 'old', kind: 'oauth', refreshToken: 'rt-1', clientId: 'cid',
        accessExpiresAt: new Date(Date.now() + 5_000).toISOString(),
      },
      { path: storePath },
    );
    const mockFetch = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return jsonResponse({ access_token: 'new', token_type: 'bearer', refresh_token: 'rt-2', expires_in: 3600 });
    });
    const opts = { env: {}, baseUrl: BASE, storePath, fetchImpl: mockFetch as unknown as typeof fetch };
    const [a, b] = await Promise.all([resolveFreshToken(opts), resolveFreshToken(opts)]);
    expect([a, b]).toEqual(['new', 'new']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((await loadToken(BASE, { path: storePath }))?.refreshToken).toBe('rt-2');
  });

  it('a refresh in flight keeps the lock however long it has held it, and has a timeout', async () => {
    const storePath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'primer-rf-')), 'tokens.json');
    await saveToken(
      {
        baseUrl: BASE, token: 'old', prefix: 'old', kind: 'oauth', refreshToken: 'rt-1', clientId: 'cid',
        accessExpiresAt: new Date(Date.now() + 5_000).toISOString(),
      },
      { path: storePath },
    );
    const spent: string[] = [];
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      spent.push(new URLSearchParams(String(init?.body)).get('refresh_token')!);
      // While this refresh is in flight its lock looks 20 s old: past the old
      // 10 s staleness, which let a second process break it.
      const old = new Date(Date.now() - 20_000);
      await fsp.utimes(`${storePath}.lock`, old, old);
      await new Promise((r) => setTimeout(r, 300));
      return jsonResponse({ access_token: 'new', token_type: 'bearer', refresh_token: 'rt-2', expires_in: 3600 });
    });
    const opts = { env: {}, baseUrl: BASE, storePath, fetchImpl: mockFetch as unknown as typeof fetch };
    const first = resolveFreshToken(opts);
    await new Promise((r) => setTimeout(r, 50));
    const second = resolveFreshToken(opts);
    expect(await Promise.all([first, second])).toEqual(['new', 'new']);
    // One refresh token spent once: the second refresher used the first's result.
    expect(spent).toEqual(['rt-1']);
  });

  it('a refresh with no answer in time drops the refresh token instead of sending it again', async () => {
    const storePath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'primer-rf-')), 'tokens.json');
    await saveToken(
      {
        baseUrl: BASE, token: 'old', prefix: 'old', kind: 'oauth', refreshToken: 'rt-1', clientId: 'cid',
        accessExpiresAt: new Date(Date.now() + 5_000).toISOString(),
      },
      { path: storePath },
    );
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    try {
      const mockFetch = vi.fn(async () => {
        throw new DOMException('timed out', 'TimeoutError');
      });
      const opts = { env: {}, baseUrl: BASE, storePath, fetchImpl: mockFetch as unknown as typeof fetch };
      expect(await resolveFreshToken(opts)).toBe('old');
      const stored = await loadToken(BASE, { path: storePath });
      expect([stored?.refreshToken, stored?.spentRefreshToken]).toEqual([undefined, 'rt-1']);
      // The next call does not try the spent token again.
      await resolveFreshToken(opts);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });
});

describe('sign-in responses are parsed, not trusted', () => {
  it('server metadata with a non-string endpoint is treated as no OAuth', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth/authorize`, token_endpoint: 42 }),
    );
    const err = await startLogin({ baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch }).catch((e) => e);
    expect(err).toBeInstanceOf(PrimerApiError);
    expect((err as Error).message).toMatch(/PRIMER_API_TOKEN/);
  });

  it('a refusal whose error_description is not a string reports the status text', async () => {
    const refusal = () =>
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: 42 }), {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'content-type': 'application/json' },
      });
    const login = await startLogin({ baseUrl: BASE, fetchImpl: primer(refusal) as unknown as typeof fetch });
    const q = new URL(login.url).searchParams;
    await fetch(`${q.get('redirect_uri')}?code=c&state=${q.get('state')}`);
    expect(await login.outcome).toEqual({ status: 'failed', message: 'Bad Request' });
  });
});

describe('token responses follow RFC 6749', () => {
  it('a refresh that does not rotate the refresh token keeps the stored one', async () => {
    const storePath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'primer-rf-')), 'tokens.json');
    await saveToken(
      {
        baseUrl: BASE, token: 'old', prefix: 'old', kind: 'oauth', refreshToken: 'rt-1', clientId: 'cid',
        accessExpiresAt: new Date(Date.now() + 5_000).toISOString(),
      },
      { path: storePath },
    );
    const mockFetch = vi.fn(async () => jsonResponse({ access_token: 'new', token_type: 'bearer' }));
    const opts = { env: {}, baseUrl: BASE, storePath, fetchImpl: mockFetch as unknown as typeof fetch };
    expect(await resolveFreshToken(opts)).toBe('new');
    expect((await loadToken(BASE, { path: storePath }))?.refreshToken).toBe('rt-1');
  });

  it('a token response without token_type is refused', async () => {
    const login = await startLogin({
      baseUrl: BASE,
      fetchImpl: primer(() => jsonResponse({ access_token: 'primer_at_abcdefgh' })) as unknown as typeof fetch,
    });
    const q = new URL(login.url).searchParams;
    await fetch(`${q.get('redirect_uri')}?code=c&state=${q.get('state')}`);
    expect(await login.outcome).toEqual({ status: 'failed', message: 'empty or invalid token response' });
  });
});
