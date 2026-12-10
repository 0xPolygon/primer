import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../db/client.ts';
import { oauthClients } from '../../db/schema.ts';
import { isLoopback, isRedirectUriAllowed, redirectMatches, verifiedName, getClient, createClient } from './clients.ts';

beforeEach(async () => {
  await db.delete(oauthClients);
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

describe('createClient + getClient', () => {
  it('round-trips', async () => {
    const created = await createClient({
      clientName: 'Claude',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    expect(created.clientId).toMatch(/^[A-Za-z0-9_-]+$/);
    const fetched = await getClient(created.clientId);
    expect(fetched?.clientName).toBe('Claude');
    expect(fetched?.redirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
  });

  it('returns null for unknown clientId', async () => {
    expect(await getClient('does-not-exist')).toBeNull();
  });
});
