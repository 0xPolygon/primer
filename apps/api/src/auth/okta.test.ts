import type { KeyObject } from 'node:crypto';

import { generateKeyPairSync, sign } from 'node:crypto';

import { afterEach, describe, it, expect, vi } from 'vitest';

import { OpenIdClientAdapter } from './okta.ts';

// The identity provider is an external system: its three HTTP endpoints are stubbed at
// fetch, and everything inside the adapter runs for real.
const ISSUER = 'https://idp.example.test';
const CLIENT_ID = 'primer-client';
const REDIRECT_URI = 'https://primer.example.test/auth/callback';

// The adapter checks the ID token's signature against the provider's published keys, so the
// tokens are signed for real. KEY_ID is the one key the stubbed provider publishes.
const KEY_ID = 'key-1';
const publishedKey = generateKeyPairSync('rsa', { modulusLength: 2048 });

function jwt(payload: Record<string, unknown>, signingKey: KeyObject = publishedKey.privateKey): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signingInput = `${part({ alg: 'RS256', typ: 'JWT', kid: KEY_ID })}.${part(payload)}`;
  return `${signingInput}.${sign('RSA-SHA256', Buffer.from(signingInput), signingKey).toString('base64url')}`;
}

function stubIdentityProvider(tokenResponse: (nonce: string) => Record<string, unknown>, nonce: () => string) {
  const requested: string[] = [];
  const withSignal = new Set<string>();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url);
    requested.push(url.pathname);
    if (init?.signal instanceof AbortSignal) withSignal.add(url.pathname);
    if (url.pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
        jwks_uri: `${ISSUER}/keys`,
      });
    }
    if (url.pathname === '/keys') {
      return Response.json({ keys: [{ ...publishedKey.publicKey.export({ format: 'jwk' }), kid: KEY_ID, alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/token') return Response.json(tokenResponse(nonce()));
    if (url.pathname === '/userinfo') return Response.json({ groups: ['primer-service-accounts'] });
    return new Response('unexpected', { status: 404 });
  });
  return { requested, withSignal };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function adapter(overrides: { scope?: string; serviceAccountClaimName?: string } = {}) {
  return new OpenIdClientAdapter({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: 'secret',
    redirectUri: REDIRECT_URI,
    scope: overrides.scope ?? 'openid profile email',
    ...(overrides.serviceAccountClaimName ? { serviceAccountClaimName: overrides.serviceAccountClaimName } : {}),
  });
}

async function signIn(
  a: OpenIdClientAdapter,
  idTokenExtra: Record<string, unknown>,
  tokenResponseExtra: Record<string, unknown> = {},
  idTokenSigningKey?: KeyObject,
) {
  let nonce = '';
  const { requested, withSignal } = stubIdentityProvider(
    (n) => ({
      access_token: jwt({ groups: ['primer-service-accounts'] }),
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: jwt({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'sub-1',
        email: 'svc@example.test',
        name: 'Svc',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        nonce: n,
        ...idTokenExtra,
      }, idTokenSigningKey),
      ...tokenResponseExtra,
    }),
    () => nonce,
  );
  const start = await a.buildAuthorizationUrl();
  nonce = start.nonce;
  const claims = await a.exchangeCode({
    code: 'code',
    state: start.state,
    nonce: start.nonce,
    codeVerifier: start.codeVerifier,
    receivedState: start.state,
  });
  return { claims, requested, withSignal };
}

describe('OpenIdClientAdapter', () => {
  it('requests the configured scope, extras included, in the authorization URL', async () => {
    stubIdentityProvider(() => ({}), () => '');
    const { url } = await adapter({ scope: 'openid profile email groups' }).buildAuthorizationUrl();
    expect(new URL(url).searchParams.get('scope')).to.equal('openid profile email groups');
  });

  it('returns the raw value of the configured claim from the ID token', async () => {
    const { claims } = await signIn(adapter({ serviceAccountClaimName: 'groups' }), {
      groups: ['staff', 'primer-service-accounts'],
    });
    expect(claims.serviceAccountClaim).to.deep.equal(['staff', 'primer-service-accounts']);
  });

  it('does not take the claim from the access token, the token response or userinfo', async () => {
    const { claims, requested } = await signIn(
      adapter({ serviceAccountClaimName: 'groups' }),
      {},
      { groups: ['primer-service-accounts'] },
    );
    expect(claims).to.not.have.property('serviceAccountClaim');
    expect(requested).to.not.include('/userinfo');
  });

  it('returns no claim when none is configured, even if the ID token carries it', async () => {
    const { claims } = await signIn(adapter(), { groups: ['primer-service-accounts'] });
    expect(claims).to.not.have.property('serviceAccountClaim');
  });

  it('bounds the token request and the key-set fetch with a timeout', async () => {
    const { withSignal } = await signIn(adapter(), {});
    expect([...withSignal]).to.include.members(['/token', '/keys']);
  });

  it('signs in after one failed discovery instead of caching the failure', async () => {
    const a = adapter();
    stubIdentityProvider(() => ({}), () => '');
    const workingFetch = globalThis.fetch;
    let discoveryFailed = false;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!discoveryFailed && new URL(new Request(input, init).url).pathname === '/.well-known/openid-configuration') {
        discoveryFailed = true;
        return new Response('unavailable', { status: 503 });
      }
      return workingFetch(input, init);
    });
    await expect(a.buildAuthorizationUrl()).rejects.toThrow();
    const { url } = await a.buildAuthorizationUrl();
    expect(new URL(url).origin).to.equal(ISSUER);
  });

  it('refuses an ID token that the provider\'s published key did not sign', async () => {
    // Same kid as the published key, so key selection succeeds and only the signature check can refuse it.
    const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await expect(signIn(adapter(), {}, {}, otherKey.privateKey)).rejects.toThrow();
  });
});

describe('OpenIdClientAdapter identity claims', () => {
  it('refuses an ID token without an email claim', async () => {
    await expect(signIn(adapter(), { email: undefined })).rejects.toThrow(
      new Error('missing required claims (sub/email/name)'),
    );
  });

  it('refuses an ID token whose name claim is empty', async () => {
    await expect(signIn(adapter(), { name: '' })).rejects.toThrow(
      new Error('missing required claims (sub/email/name)'),
    );
  });

  it('reads a non-string identity claim as text, as sign-in always has', async () => {
    const { claims } = await signIn(adapter(), { name: 42 });
    expect(claims).to.deep.equal({ sub: 'sub-1', email: 'svc@example.test', name: '42' });
  });
});
