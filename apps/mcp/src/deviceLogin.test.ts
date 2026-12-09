import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PrimerApiError } from './client.ts';
import { pollOnce, pollUntil, resolveFreshToken, startDeviceLogin } from './deviceLogin.ts';
import { loadClientId, loadToken, saveClientId, saveToken } from './tokenStore.ts';

/** Convenience: extract first call args from a vi.fn typed as fetch. */
function firstCall(mockFetch: ReturnType<typeof vi.fn>): [string, RequestInit] {
  return mockFetch.mock.calls[0] as unknown as [string, RequestInit];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain' },
  });
}

const BASE = 'http://localhost:3000';

describe('startDeviceLogin', () => {
  let storePath: string;
  beforeEach(async () => {
    storePath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'primer-dl-')), 'tokens.json');
  });

  const deviceAuth = {
    device_code: 'dev-abc',
    user_code: 'WXYZ-1234',
    verification_uri: 'http://localhost:3000/oauth/device',
    verification_uri_complete: 'http://localhost:3000/oauth/device?user_code=WXYZ-1234',
    expires_in: 600,
    interval: 5,
  };

  const ISSUER = 'https://primer.example';
  const meta = () => jsonResponse({ issuer: ISSUER, device_authorization_endpoint: `${ISSUER}/oauth/device_authorization` });
  const legacy = {
    deviceCode: 'dev-old',
    userCode: 'AAAA-1111',
    verificationUri: 'http://localhost:3000/device',
    verificationUriComplete: 'http://localhost:3000/device?code=AAAA-1111',
    expiresIn: 600,
    interval: 5,
  };
  // Shapes master answers with (apps/api on origin/master): register 400 for an
  // unknown grant type; the auth middleware 302s a non-API path to the login page.
  const htmlLogin = () => new Response('<!doctype html><title>Sign in</title>', { status: 200, headers: { 'content-type': 'text/html' } });
  const redirect = () => new Response(null, { status: 302, headers: { location: '/auth/login?return_to=%2Foauth%2Fdevice_authorization' } });

  function server(over: { meta?: () => Response; register?: () => Response; device?: () => Response }) {
    return vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) return (over.meta ?? meta)();
      if (url.endsWith('/oauth/register')) return (over.register ?? (() => jsonResponse({ client_id: 'cid-1' }, 201)))();
      if (url.endsWith('/oauth/device_authorization')) return (over.device ?? (() => jsonResponse(deviceAuth)))();
      if (url.endsWith('/api/device/authorize')) return jsonResponse(legacy);
      return textResponse('Not Found', 404);
    });
  }

  it('registers once, caches the client, and POSTs the form to /oauth/device_authorization', async () => {
    const mockFetch = server({});
    const f = mockFetch as unknown as typeof fetch;
    const first = await startDeviceLogin({ baseUrl: BASE, clientLabel: 'laptop', fetchImpl: f, storePath });
    await startDeviceLogin({ baseUrl: BASE, clientLabel: 'laptop', fetchImpl: f, storePath });

    expect(first).toMatchObject({ kind: 'oauth', clientId: 'cid-1', deviceCode: 'dev-abc', userCode: 'WXYZ-1234', interval: 5 });
    const urls = mockFetch.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => u.endsWith('/oauth/register'))).toHaveLength(1);
    const authCall = mockFetch.mock.calls.find((c) => c[0].endsWith('/oauth/device_authorization')) as unknown as [string, RequestInit];
    expect(authCall[1].redirect).toBe('manual');
    const form = new URLSearchParams(authCall[1].body as string);
    expect(form.get('scope')).toBe('read write share');
    expect(form.get('client_id')).toBe('cid-1');
    // The audience comes from the issuer, not from the configured base URL.
    expect(form.get('resource')).toBe(`${ISSUER}/mcp`);
  });

  it.each([
    ['metadata 404', { meta: () => textResponse('Not Found', 404) }],
    ['metadata is an HTML page', { meta: htmlLogin }],
    ['register 400 (master)', { register: () => jsonResponse({ error: 'invalid_client_metadata' }, 400) }],
    ['register 302', { register: redirect }],
    ['device_authorization 302 (master)', { device: redirect }],
    ['device_authorization 401', { device: () => jsonResponse({ error: 'unauthenticated' }, 401) }],
    ['device_authorization 404', { device: () => textResponse('Not Found', 404) }],
    ['device_authorization answers HTML', { device: htmlLogin }],
  ])('falls back to /api/device when %s', async (_name, over) => {
    const mockFetch = server(over);
    const res = await startDeviceLogin({ baseUrl: BASE, fetchImpl: mockFetch as unknown as typeof fetch, storePath });
    expect(res).toMatchObject({ kind: 'legacy', deviceCode: 'dev-old' });
    expect(mockFetch.mock.calls.at(-1)![0]).toBe(`${BASE}/api/device/authorize`);
  });

  it('a 5xx from the device endpoint is an error, not a fallback', async () => {
    const mockFetch = server({ device: () => jsonResponse({ error: 'server_error' }, 500) });
    await expect(
      startDeviceLogin({ baseUrl: BASE, fetchImpl: mockFetch as unknown as typeof fetch, storePath }),
    ).rejects.toBeInstanceOf(PrimerApiError);
  });

  it('re-registers once when the cached client is unknown', async () => {
    let calls = 0;
    const mockFetch = server({
      device: () => (++calls === 1 ? jsonResponse({ error: 'invalid_client' }, 401) : jsonResponse(deviceAuth)),
    });
    await saveClientId(BASE, 'stale', { path: storePath });
    const res = await startDeviceLogin({ baseUrl: BASE, fetchImpl: mockFetch as unknown as typeof fetch, storePath });
    expect(res).toMatchObject({ kind: 'oauth', clientId: 'cid-1' });
    expect(await loadClientId(BASE, { path: storePath })).toBe('cid-1');
  });
});

describe('oauth token poll and refresh', () => {
  it('parses the snake_case token response', async () => {
    const mockFetch = vi.fn(async () =>
      jsonResponse({ access_token: 'primer_at_abcdefgh', refresh_token: 'primer_rt_x', expires_in: 3600 }),
    );
    const res = await pollOnce({
      baseUrl: BASE, deviceCode: 'dev', kind: 'oauth', clientId: 'cid',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(res).toMatchObject({ status: 'approved', kind: 'oauth', token: 'primer_at_abcdefgh', refreshToken: 'primer_rt_x' });
    const form = new URLSearchParams((mockFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
    expect(form.get('resource')).toBeNull();
  });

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
      return jsonResponse({ access_token: 'new', refresh_token: 'rt-2', expires_in: 3600 });
    });
    const opts = { env: {}, baseUrl: BASE, storePath, fetchImpl: mockFetch as unknown as typeof fetch };
    const [a, b] = await Promise.all([resolveFreshToken(opts), resolveFreshToken(opts)]);
    expect([a, b]).toEqual(['new', 'new']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect((await loadToken(BASE, { path: storePath }))?.refreshToken).toBe('rt-2');
  });
});

describe('pollOnce', () => {
  it('returns approved on 200 with token body', async () => {
    const body = {
      token: 'primer_pat_abcdef',
      tokenPrefix: 'primer_pat_abcd',
      tokenId: 'tok-123',
      expiresAt: '2026-09-01T00:00:00.000Z',
    };
    const mockFetch = vi.fn(async () => jsonResponse(body, 200));

    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev-abc',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(result).toEqual({
      status: 'approved',
      kind: 'legacy',
      token: body.token,
      tokenPrefix: body.tokenPrefix,
      tokenId: body.tokenId,
      expiresAt: body.expiresAt,
    });

    const [url, init] = firstCall(mockFetch);
    expect(url).toBe('http://localhost:3000/api/device/token');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ deviceCode: 'dev-abc' });
  });

  it('handles expiresAt as null', async () => {
    const body = {
      token: 'primer_pat_x',
      tokenPrefix: 'primer_pat_x',
      tokenId: 'tok-2',
      expiresAt: null,
    };
    const mockFetch = vi.fn(async () => jsonResponse(body, 200));

    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(result).toEqual({
      status: 'approved',
      kind: 'legacy',
      token: body.token,
      tokenPrefix: body.tokenPrefix,
      tokenId: body.tokenId,
      expiresAt: null,
    });
  });

  it('returns pending on 400 authorization_pending', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'authorization_pending' }, 400));
    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(result).toEqual({ status: 'pending' });
  });

  it('returns slow_down on 400 slow_down', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'slow_down' }, 400));
    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(result).toEqual({ status: 'slow_down' });
  });

  it('returns denied on 400 access_denied', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'access_denied' }, 400));
    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(result).toEqual({ status: 'denied' });
  });

  it('returns expired on 400 expired_token', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'expired_token' }, 400));
    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(result).toEqual({ status: 'expired' });
  });

  it('returns expired on 400 invalid_grant (terminal)', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 400));
    const result = await pollOnce({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(result).toEqual({ status: 'expired' });
  });

  it('throws PrimerApiError(bad_request) on 400 with unknown error code', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'wat' }, 400));
    try {
      await pollOnce({
        baseUrl: BASE,
        deviceCode: 'dev',
        kind: 'legacy',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PrimerApiError);
      expect((err as PrimerApiError).code).toBe('bad_request');
      expect((err as PrimerApiError).status).toBe(400);
    }
  });

  it('throws PrimerApiError(bad_request) on non-400/200 status', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'internal' }, 500));
    try {
      await pollOnce({
        baseUrl: BASE,
        deviceCode: 'dev',
        kind: 'legacy',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PrimerApiError);
      expect((err as PrimerApiError).code).toBe('bad_request');
      expect((err as PrimerApiError).status).toBe(500);
    }
  });

  it('throws PrimerApiError(network) on fetch rejection', async () => {
    const mockFetch = vi.fn(async () => {
      throw new TypeError('ECONNREFUSED');
    });
    try {
      await pollOnce({
        baseUrl: BASE,
        deviceCode: 'dev',
        kind: 'legacy',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PrimerApiError);
      expect((err as PrimerApiError).code).toBe('network');
    }
  });

  it('tolerates a non-JSON 400 body (treats as unknown error → bad_request)', async () => {
    const mockFetch = vi.fn(async () => textResponse('bad', 400));
    try {
      await pollOnce({
        baseUrl: BASE,
        deviceCode: 'dev',
        kind: 'legacy',
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PrimerApiError);
      expect((err as PrimerApiError).code).toBe('bad_request');
    }
  });
});

describe('pollUntil', () => {
  it('returns immediately on approved without sleeping', async () => {
    const body = {
      token: 'primer_pat_x',
      tokenPrefix: 'primer_pat_x',
      tokenId: 'tok',
      expiresAt: null,
    };
    const mockFetch = vi.fn(async () => jsonResponse(body, 200));
    const sleep = vi.fn(async () => {});

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
    });

    expect(result.status).toBe('approved');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(0);
  });

  it('returns immediately on denied', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'access_denied' }, 400));
    const sleep = vi.fn(async () => {});

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
    });

    expect(result).toEqual({ status: 'denied' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(0);
  });

  it('returns immediately on expired', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'expired_token' }, 400));
    const sleep = vi.fn(async () => {});

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
    });

    expect(result).toEqual({ status: 'expired' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps polling on pending and sleeps with the server interval', async () => {
    const approved = {
      token: 'primer_pat_x',
      tokenPrefix: 'primer_pat_x',
      tokenId: 'tok',
      expiresAt: null,
    };
    let call = 0;
    const mockFetch = vi.fn(async () => {
      call += 1;
      if (call < 3) return jsonResponse({ error: 'authorization_pending' }, 400);
      return jsonResponse(approved, 200);
    });
    const sleep = vi.fn(async () => {});

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
    });

    expect(result.status).toBe('approved');
    expect(mockFetch).toHaveBeenCalledTimes(3);
    // Slept twice (after each pending), both at 5000ms.
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 5000);
    expect(sleep).toHaveBeenNthCalledWith(2, 5000);
  });

  it('slow_down adds 5 s each time', async () => {
    const approved = { token: 't', tokenPrefix: 'p', tokenId: 'i', expiresAt: null };
    const responses: Array<() => Response> = [
      () => jsonResponse({ error: 'slow_down' }, 400),
      () => jsonResponse({ error: 'slow_down' }, 400),
      () => jsonResponse({ error: 'authorization_pending' }, 400),
      () => jsonResponse(approved, 200),
    ];
    let i = 0;
    const mockFetch = vi.fn(async () => responses[i++]!());
    const sleep = vi.fn(async () => {});

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
    });

    expect(result.status).toBe('approved');
    // The raised interval persists past the slow_down responses.
    expect((sleep.mock.calls as unknown as Array<[number]>).map((c) => c[0])).toEqual([10000, 15000, 15000]);
  });

  it('returns { status: "pending" } on timeout (does NOT throw)', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'authorization_pending' }, 400));
    // Fake clock: every sleep advances `now` by the given ms.
    let now = 1_000;
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    const nowFn = () => now;

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      timeoutMs: 10_000,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
      nowFn,
    });

    expect(result).toEqual({ status: 'pending', interval: 5 });
    // 10s window / 5s interval = 2 polls before the third would push us past.
    // The exact count isn't load-bearing — what matters is timeout returns
    // pending rather than throwing. But we do expect MULTIPLE polls happened.
    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('retries on network errors up to 3 times then surfaces', async () => {
    const mockFetch = vi.fn(async () => {
      throw new TypeError('ECONNREFUSED');
    });
    const sleep = vi.fn(async () => {});

    try {
      await pollUntil({
        baseUrl: BASE,
        deviceCode: 'dev',
        kind: 'legacy',
        interval: 5,
        fetchImpl: mockFetch as unknown as typeof fetch,
        sleep,
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PrimerApiError);
      expect((err as PrimerApiError).code).toBe('network');
    }
    // 3 retries means 4 fetch attempts total (the original + 3 retries).
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('a transient network error followed by approved succeeds', async () => {
    const approved = {
      token: 't',
      tokenPrefix: 'p',
      tokenId: 'i',
      expiresAt: null,
    };
    let call = 0;
    const mockFetch = vi.fn(async () => {
      call += 1;
      if (call === 1) throw new TypeError('temporary glitch');
      return jsonResponse(approved, 200);
    });
    const sleep = vi.fn(async () => {});

    const result = await pollUntil({
      baseUrl: BASE,
      deviceCode: 'dev',
      kind: 'legacy',
      interval: 5,
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleep,
    });

    expect(result.status).toBe('approved');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('non-network PrimerApiError propagates immediately (no retry)', async () => {
    const mockFetch = vi.fn(async () => jsonResponse({ error: 'wat' }, 400));
    const sleep = vi.fn(async () => {});

    try {
      await pollUntil({
        baseUrl: BASE,
        deviceCode: 'dev',
        kind: 'legacy',
        interval: 5,
        fetchImpl: mockFetch as unknown as typeof fetch,
        sleep,
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PrimerApiError);
      expect((err as PrimerApiError).code).toBe('bad_request');
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
