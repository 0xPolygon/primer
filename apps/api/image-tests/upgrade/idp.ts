import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServerOptions } from 'node:https';

import { createHash, generateKeyPairSync, randomBytes, sign, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

/**
 * A stand-in for the identity provider, so that the upgrade test signs people
 * in the way production does: Primer runs with AUTH_MODE=okta and finds this
 * provider by OpenID Connect discovery, sends the browser to its authorize
 * endpoint, and trades the code at its token endpoint.
 *
 * It runs in a container of its own on the run's network, started from the
 * Node image Primer itself is built on, with this file mounted and nothing
 * else: Node built-ins only, no package. The harness also imports PEOPLE
 * from here; the server starts only when Node runs this file directly.
 *
 * What makes it a faithful counterpart for the client Primer uses:
 * - HTTPS only, with a certificate for the issuer's host name from the run's
 *   own CA, which Primer trusts through NODE_EXTRA_CA_CERTS;
 * - ID tokens signed with RS256 by a key pair made when it starts, published
 *   as a JWKS;
 * - the authorize step records the S256 code challenge and the nonce; the
 *   token step checks the code verifier and the redirect_uri, accepts
 *   client_secret_basic and client_secret_post, and returns the nonce in the
 *   ID token.
 * The person is chosen by login_hint from the fixed table below, so the test
 * says who signs in. Nothing asserts anything about the provider itself.
 */

export interface TablePerson {
  /** The subject, which Primer uses as the user's id. */
  sub: string;
  email: string;
  name: string;
}

/** The people who can sign in. The harness adds login_hint=<email> to the authorize URL. */
export const PEOPLE = {
  'seed-owner': { sub: 'seed-owner', email: 'avery.seed@example.com', name: 'Avery Seed' },
  'seed-reviewer': { sub: 'seed-reviewer', email: 'blake.seed@example.com', name: 'Blake Seed' },
  // Holds no role on a private document: the outsider the access probes use.
  'seed-stranger': { sub: 'seed-stranger', email: 'casey.seed@example.com', name: 'Casey Seed' },
} as const satisfies Record<string, TablePerson>;

const CODE_TTL_MS = 60_000;
const ID_TOKEN_TTL_S = 300;

interface Pending {
  person: TablePerson;
  redirectUri: string;
  codeChallenge: string;
  nonce: string;
  expiresAt: number;
}

function base64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function serve(): void {
  const issuer = required('IDP_ISSUER');
  const clientId = required('IDP_CLIENT_ID');
  const clientSecret = required('IDP_CLIENT_SECRET');
  const redirectUri = required('IDP_REDIRECT_URI');
  const tls: ServerOptions = {
    cert: readFileSync('/idp/tls/server.pem'),
    key: readFileSync('/idp/tls/server.key'),
  };

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = base64url(createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest()).slice(0, 16);
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] };
  const pending = new Map<string, Pending>();

  function idToken(person: TablePerson, nonce: string): string {
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
    const payload = base64url(
      JSON.stringify({
        iss: issuer,
        sub: person.sub,
        aud: clientId,
        iat: now,
        exp: now + ID_TOKEN_TTL_S,
        nonce,
        email: person.email,
        name: person.name,
      }),
    );
    const signature = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
    return `${header}.${payload}.${base64url(signature)}`;
  }

  function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  function authorize(url: URL, res: ServerResponse): void {
    const q = url.searchParams;
    const refuse = (description: string) => json(res, 400, { error: 'invalid_request', error_description: description });
    if (q.get('client_id') !== clientId) return refuse('unknown client_id');
    if (q.get('redirect_uri') !== redirectUri) return refuse('redirect_uri is not the registered one');
    if (q.get('response_type') !== 'code') return refuse('response_type must be code');
    if (!(q.get('scope') ?? '').split(' ').includes('openid')) return refuse('scope must include openid');
    if (q.get('code_challenge_method') !== 'S256') return refuse('code_challenge_method must be S256');
    const codeChallenge = q.get('code_challenge') ?? '';
    if (codeChallenge === '') return refuse('code_challenge is required');
    const nonce = q.get('nonce') ?? '';
    if (nonce === '') return refuse('nonce is required');
    const person = Object.values(PEOPLE).find((p) => p.email === q.get('login_hint'));
    if (!person) return refuse('login_hint names nobody in the table');

    const code = base64url(randomBytes(32));
    pending.set(code, { person, redirectUri, codeChallenge, nonce, expiresAt: Date.now() + CODE_TTL_MS });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    const state = q.get('state');
    if (state !== null) back.searchParams.set('state', state);
    res.writeHead(302, { location: back.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  /** client_secret_basic or client_secret_post, exactly one of them. */
  function clientAuthenticated(req: IncomingMessage, form: URLSearchParams): boolean {
    const header = req.headers.authorization ?? '';
    const inBody = form.has('client_secret');
    if (header.startsWith('Basic ')) {
      if (inBody) return false;
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon < 0) return false;
      const id = decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' '));
      const secret = decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' '));
      return id === clientId && sameSecret(secret, clientSecret);
    }
    if (header !== '' || !inBody) return false;
    return form.get('client_id') === clientId && sameSecret(form.get('client_secret') ?? '', clientSecret);
  }

  function token(req: IncomingMessage, form: URLSearchParams, res: ServerResponse): void {
    if (!clientAuthenticated(req, form)) {
      return json(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="token"' });
    }
    if (form.get('grant_type') !== 'authorization_code') return json(res, 400, { error: 'unsupported_grant_type' });
    const code = form.get('code') ?? '';
    const grant = pending.get(code);
    pending.delete(code);
    const invalid = (description: string) => json(res, 400, { error: 'invalid_grant', error_description: description });
    if (!grant || grant.expiresAt < Date.now()) return invalid('unknown or expired code');
    if (form.get('redirect_uri') !== grant.redirectUri) return invalid('redirect_uri does not match the authorize request');
    const verifier = form.get('code_verifier') ?? '';
    if (base64url(createHash('sha256').update(verifier).digest()) !== grant.codeChallenge) {
      return invalid('code_verifier does not match the code challenge');
    }
    json(res, 200, {
      access_token: base64url(randomBytes(32)),
      token_type: 'Bearer',
      expires_in: ID_TOKEN_TTL_S,
      scope: 'openid profile email',
      id_token: idToken(grant.person, grant.nonce),
    });
  }

  const server = createServer(tls, (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    const done = () => console.log(`idp: ${req.method} ${url.pathname} ${res.statusCode}`);
    res.on('finish', done);
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'profile', 'email'],
        claims_supported: ['sub', 'email', 'name'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
    }
    if (req.method === 'GET' && url.pathname === '/jwks') return json(res, 200, jwks);
    if (req.method === 'GET' && url.pathname === '/authorize') return authorize(url, res);
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => token(req, new URLSearchParams(Buffer.concat(chunks).toString('utf8')), res));
      return;
    }
    json(res, 404, { error: 'not_found' });
  });
  server.listen(8443, () => console.log(`idp: listening as ${issuer}`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

if (import.meta.main) serve();
