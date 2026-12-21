import { deleteOAuthClients } from '@primer/db/testing';
import { describe, it, expect, beforeEach } from 'vitest';

import { getTestDatabase } from '../../testing/database.ts';
import {
  isLoopback,
  isRedirectUriAllowed,
  redirectMatches,
  verifiedName,
  createClient,
  hostedPlatform,
  isPlatformCallback,
} from './clients.ts';
import { PLATFORM_ENV, withApp, withHostedPlatform } from './testlib.ts';

const db = getTestDatabase();

beforeEach(async () => {
  await deleteOAuthClients({ database: db });
});

describe('isRedirectUriAllowed', () => {
  it('accepts the allow-listed callback and loopback http on any port', () => {
    for (const uri of [
      'https://claude.ai/api/mcp/auth_callback',
      'http://127.0.0.1:8123/cb',
      'http://127.0.0.1/callback',
      'http://localhost:8123/cb',
    ]) expect({ uri, ok: isRedirectUriAllowed(uri) }).toEqual({ uri, ok: true });
  });

  it('refuses other https callbacks, http off loopback, fragments, userinfo and junk', () => {
    for (const uri of [
      'https://agents.example.com/oauth/callback',
      'https://claude.ai/api/mcp/other',
      'http://[::1]:65535/cb',
      'http://claude.ai/api/mcp/auth_callback',
      'http://127.0.0.1.evil.com/cb',
      'https://claude.ai/cb#',
      'https://a@claude.ai/cb',
      'https://@claude.ai/cb',
      'https:\\\\a:b@claude.ai/cb',
      'javascript:alert(1)',
      'not a url',
    ]) expect({ uri, ok: isRedirectUriAllowed(uri) }).toEqual({ uri, ok: false });
  });
});

describe('isLoopback', () => {
  it('reads the parsed host, so a callback stored in any case still counts', () => {
    expect(isLoopback('http://LOCALHOST:8123/cb')).toBe(true);
    expect(isLoopback('http://127.0.0.1/callback')).toBe(true);
    expect(isLoopback('https://claude.ai/api/mcp/auth_callback')).toBe(false);
    expect(isLoopback('http://127.0.0.1.evil.com/cb')).toBe(false);
  });
});

describe('redirectMatches', () => {
  it('is exact, except a loopback port', () => {
    const reg = ['http://127.0.0.1/callback', 'https://app.example.com/cb'];
    expect(redirectMatches(reg, 'http://127.0.0.1:51234/callback')).toBe(true);
    expect(redirectMatches(reg, 'https://app.example.com/cb')).toBe(true);
    expect(redirectMatches(reg, 'https://app.example.com:8443/cb')).toBe(false);
    expect(redirectMatches(reg, 'http://127.0.0.1:51234/other')).toBe(false);
    expect(redirectMatches(reg, 'http://localhost:51234/callback')).toBe(false);
    expect(redirectMatches(reg, 'http://127.0.0.1:99999/callback')).toBe(false);
  });
});

describe('verifiedName', () => {
  const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
  it('names claude.ai only when its callback is the sole one registered', () => {
    expect(verifiedName({ redirectUris: [CLAUDE] }, CLAUDE)).toBe('Claude');
    expect(verifiedName({ redirectUris: [CLAUDE, 'https://evil.example.com/cb'] }, CLAUDE)).toBeNull();
    expect(verifiedName({ redirectUris: ['https://evil.example.com/cb'] }, 'https://evil.example.com/cb')).toBeNull();
  });
});

describe('hostedPlatform', () => {
  it('is off when nothing is set, and refuses a half-set or malformed config', () => {
    expect(hostedPlatform({})).toBeNull();
    expect(hostedPlatform(PLATFORM_ENV)).toEqual({
      domain: 'agents.example.com',
      name: 'Example Agents',
      callbackPath: '/primer/callback',
    });
    expect(hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_DOMAIN: 'Agents.Example.COM' })?.domain).toBe('agents.example.com');
    expect(() => hostedPlatform({ OAUTH_PLATFORM_DOMAIN: 'agents.example.com' })).toThrow();
    expect(() => hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_NAME: '' })).toThrow();
    expect(() => hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_DOMAIN: 'com' })).toThrow();
    expect(() => hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_DOMAIN: 'https://agents.example.com' })).toThrow();
    expect(() => hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_CALLBACK_PATH: 'primer/callback' })).toThrow();
    expect(() => hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_CALLBACK_PATH: '/cb?x=1' })).toThrow();
    expect(() => hostedPlatform({ ...PLATFORM_ENV, OAUTH_PLATFORM_CALLBACK_PATH: '/primer/../callback' })).toThrow();
  });
});

describe('createApp with a half-set hosted platform config', () => {
  withHostedPlatform(false);

  it('refuses to start', async () => {
    process.env.OAUTH_PLATFORM_DOMAIN = PLATFORM_ENV.OAUTH_PLATFORM_DOMAIN;
    await expect(withApp(async () => undefined)).rejects.toThrow('OAUTH_PLATFORM_NAME');
  });
});

describe('hosted platform callbacks', () => {
  const ok = 'https://alice.agents.example.com/primer/callback';
  const refused = [
    'https://agents.example.com/primer/callback',
    'https://a.b.agents.example.com/primer/callback',
    'https://alice.agents.example.com/other',
    'https://alice.agents.example.com/primer/callback/',
    'https://alice.agents.example.com/primer/callback?x=1',
    'https://alice.agents.example.com/primer/callback#',
    'http://alice.agents.example.com/primer/callback',
    'https://alice.agents.example.com:8443/primer/callback',
    'https://alice.agents.example.com:443/primer/callback',
    'https://u@alice.agents.example.com/primer/callback',
    'https://-alice.agents.example.com/primer/callback',
    'https://alice.agents.example.com.evil.com/primer/callback',
    'https://aliceagents.example.com/primer/callback',
    // A URL parser would read each of these as an instance callback, or
    // something close to one; the raw-string compare must refuse them all.
    'https://alice.agents.example.com@evil.com/primer/callback',
    'https:\\\\alice.agents.example.com\\primer\\callback',
    'https://alice.agents.example.com\\primer\\callback',
    'https://alice.agents.example.com/x/../primer/callback',
    'https://alice.agents.example.com/primer/./callback',
    'https://alice.agents.example.com/primer/call\tback',
    'https://alice.agents.example.com/primer/callback\n',
    'https://ali\nce.agents.example.com/primer/callback',
    'https://alice.agents.example.com/primer%2Fcallback',
    'https://alice.agents.example.com/primer/%2e/callback',
    'https://alice.agents.example.com//primer/callback',
    'https://.agents.example.com/primer/callback',
    'https://alice.agents.example.com./primer/callback',
    'https://alice-.agents.example.com/primer/callback',
    'https://al_ice.agents.example.com/primer/callback',
    `https://${'a'.repeat(64)}.agents.example.com/primer/callback`,
    'HTTPS://alice.agents.example.com/primer/callback',
    ' https://alice.agents.example.com/primer/callback',
    'https://alice.agents.example.com/primer/callback ',
    'https://alice.agents.example.com/primer/callback?',
    'https://alice.agents.example.com/Primer/Callback',
  ];

  describe('with the feature off', () => {
    withHostedPlatform(false);

    it('are refused', () => {
      expect(isRedirectUriAllowed(ok)).toBe(false);
      expect(verifiedName({ redirectUris: [ok] }, ok)).toBeNull();
    });
  });

  describe('with a platform configured', () => {
    withHostedPlatform();

    it('accept one DNS label under the domain on the exact path, the host in any case', () => {
      for (const uri of [ok, 'https://a-1.agents.example.com/primer/callback', 'https://Alice.Agents.Example.com/primer/callback']) {
        expect({ uri, ok: isRedirectUriAllowed(uri) }).toEqual({ uri, ok: true });
      }
    });

    it('refuse the bare domain, two labels, another path, http, a port, userinfo, query and fragment', () => {
      for (const uri of refused) {
        expect({ uri, ok: isRedirectUriAllowed(uri) || isPlatformCallback(uri) }).toEqual({ uri, ok: false });
      }
    });

    it('name a client by the configured name only when that callback is its sole one', () => {
      expect(verifiedName({ redirectUris: [ok] }, ok)).toBe('Example Agents');
      const other = 'https://bob.agents.example.com/primer/callback';
      expect(verifiedName({ redirectUris: [ok, other] }, ok)).toBeNull();
      expect(verifiedName({ redirectUris: [ok, 'http://127.0.0.1/cb'] }, ok)).toBeNull();
      expect(verifiedName({ redirectUris: ['http://127.0.0.1/cb'] }, 'http://127.0.0.1/cb')).toBeNull();
    });

    it('match exactly at /authorize', () => {
      expect(redirectMatches([ok], ok)).toBe(true);
      expect(redirectMatches([ok], 'https://bob.agents.example.com/primer/callback')).toBe(false);
    });
  });
});

describe('createClient + getClient', () => {
  it('round-trips', async () => {
    const created = await createClient({
      clients: getTestDatabase().oauth.clients,
      clientName: 'Claude',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    expect(created.clientId).toMatch(/^[A-Za-z0-9_-]+$/);
    const fetched = await getTestDatabase().oauth.clients.getClient({ clientId: created.clientId });
    expect(fetched?.clientName).toBe('Claude');
    expect(fetched?.redirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
  });

  it('returns null for unknown clientId', async () => {
    expect(await getTestDatabase().oauth.clients.getClient({ clientId: 'does-not-exist' })).toBeNull();
  });
});
