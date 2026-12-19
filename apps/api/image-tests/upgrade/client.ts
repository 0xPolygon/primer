import { request } from 'node:https';

import { PEOPLE } from './idp.ts';

/**
 * HTTP as the people of the identity provider's table (idp.ts), signed in
 * through the provider, or as one of their API keys, or as a client that
 * holds no credential of its own (an OAuth connector registering or trading
 * a code). Only HTTP: the upgrade test reaches the server the way a client
 * would.
 */

export type Person = keyof typeof PEOPLE;

export const PERSONS = Object.keys(PEOPLE) as Person[];

export type Actor =
  | { person: Person; session: string }
  | { key: string; token: string; owner: string }
  | { client: string };

export interface Reply {
  status: number;
  body: unknown;
  /** The Location header of a redirect. */
  location?: string;
}

/** The identity provider as the harness reaches it from the host. */
export interface Provider {
  /** The issuer, exactly as Primer is configured with it. */
  issuer: string;
  /** Where its port is published, `127.0.0.1:<port>`. */
  hostPort: string;
  /** The run's CA, the only certificate authority the harness trusts for it. */
  ca: Buffer;
}

const SESSION_COOKIE = 'primer_sid';
const STATE_COOKIE = 'primer_auth_state';

export function actorName(actor: Actor): string {
  if ('person' in actor) return actor.person;
  if ('key' in actor) return `key "${actor.key}"`;
  return actor.client;
}

/** Puts the seed's ids into a path written with step names: `/api/versions/:version/threads`. */
export function fillPath(pattern: string, ids: Readonly<Record<string, string>>): string {
  return pattern.replace(/:([a-z]+)/g, (_, name: string) => {
    const id = ids[name];
    if (id === undefined) throw new Error(`no seed step named "${name}" for ${pattern}`);
    return encodeURIComponent(id);
  });
}

export async function call(base: string, actor: Actor, method: string, path: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = {};
  if ('person' in actor) {
    // The session cookie is Secure, and this origin is http://127.0.0.1, so the
    // harness sends it itself (signIn checks that the server takes it).
    headers.cookie = `${SESSION_COOKIE}=${actor.session}`;
    if (method !== 'GET') headers['x-primer-csrf'] = '1';
  } else if ('key' in actor) {
    headers.authorization = `Bearer ${actor.token}`;
  }
  let payload: BodyInit | undefined;
  if (body instanceof FormData || body instanceof URLSearchParams) {
    payload = body;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(new URL(path, base), {
    method,
    headers,
    body: payload,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const json = (res.headers.get('content-type') ?? '').includes('application/json');
  const location = res.headers.get('location') ?? undefined;
  return { status: res.status, body: json && text !== '' ? JSON.parse(text) : text, ...(location ? { location } : {}) };
}

/**
 * A GET to the identity provider from the host. It connects to the port
 * published on 127.0.0.1 and checks the certificate against the run's CA and
 * the issuer's host name; the URL itself is sent as given (path, query and
 * Host header), only the place it connects to differs.
 */
export function providerGet(provider: Provider, url: URL): Promise<{ status: number; location?: string; body: string }> {
  const colon = provider.hostPort.lastIndexOf(':');
  return new Promise((resolveReply, reject) => {
    const req = request(
      {
        host: provider.hostPort.slice(0, colon),
        port: Number(provider.hostPort.slice(colon + 1)),
        servername: url.hostname,
        ca: provider.ca,
        method: 'GET',
        path: `${url.pathname}${url.search}`,
        headers: { host: url.host },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolveReply({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            ...(typeof res.headers.location === 'string' ? { location: res.headers.location } : {}),
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error(`no answer from ${url.origin} within 10 s`)));
    req.on('error', reject);
    req.end();
  });
}

/** `error: message` of a refusal; never anything else from the body. */
function refusalOf(body: unknown): string {
  if (typeof body === 'object' && body !== null) {
    const { error, message, error_description } = body as Record<string, unknown>;
    return [error, message ?? error_description].filter((x) => typeof x === 'string').join(': ');
  }
  return typeof body === 'string' ? body.slice(0, 200) : '';
}

/** The value of one cookie a response sets, as sent (still encoded), and its attributes. */
function setCookie(res: Response, name: string): { value: string; attributes: string[] } | undefined {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  if (!line) return undefined;
  const [pair, ...attributes] = line.split(';').map((s) => s.trim());
  return { value: pair.slice(name.length + 1), attributes: attributes.map((a) => a.toLowerCase()) };
}

/**
 * Signs a person of the provider's table in, as a browser would:
 * GET /auth/login, the provider's authorize URL it redirects to (with
 * login_hint added, which picks the person), and GET /auth/callback with the
 * code. Returns the session cookie's value.
 */
export async function signIn(base: string, person: Person, provider: Provider): Promise<string> {
  const who = PEOPLE[person];
  const fail = (what: string) => new Error(`sign-in of ${person} through the identity provider failed: ${what}`);
  const timeout = () => AbortSignal.timeout(30_000);

  const login = await fetch(new URL('/auth/login', base), { redirect: 'manual', signal: timeout() });
  if (login.status !== 302) throw fail(`GET /auth/login answered ${login.status} ${refusalOf(await login.json().catch(() => ''))}`);
  const authorize = new URL(login.headers.get('location') ?? '', base);
  if (authorize.origin !== new URL(provider.issuer).origin) {
    throw fail(`GET /auth/login redirected to ${authorize.origin}, not to the issuer ${provider.issuer}`);
  }
  const state = setCookie(login, STATE_COOKIE);
  if (!state) throw fail('GET /auth/login set no state cookie');

  authorize.searchParams.set('login_hint', who.email);
  const back = await providerGet(provider, authorize);
  if (back.status !== 302 || !back.location) throw fail(`the provider's authorize step answered ${back.status} ${back.body.slice(0, 200)}`);
  const callback = new URL(back.location);
  if (callback.origin !== new URL(base).origin || callback.pathname !== '/auth/callback') {
    throw fail(`the provider redirected to ${callback.origin}${callback.pathname}, not to ${base}/auth/callback`);
  }

  const done = await fetch(callback, {
    headers: { cookie: `${STATE_COOKIE}=${state.value}` },
    redirect: 'manual',
    signal: timeout(),
  });
  if (done.status !== 302) throw fail(`GET /auth/callback answered ${done.status} ${refusalOf(await done.json().catch(() => ''))}`);
  const session = setCookie(done, SESSION_COOKIE);
  if (!session) throw fail('GET /auth/callback set no session cookie');
  if (!session.attributes.includes('secure')) throw fail('the session cookie is not Secure, as it is in production');

  // The one check that a Secure cookie, sent over http://127.0.0.1, is taken.
  const me = await call(base, { person, session: session.value }, 'GET', '/api/me');
  const id = typeof me.body === 'object' && me.body !== null ? (me.body as { id?: unknown }).id : undefined;
  if (me.status !== 200 || id !== who.sub) {
    throw fail(`GET /api/me with the new session cookie over ${base} answered ${me.status} as ${String(id)}`);
  }
  return session.value;
}
