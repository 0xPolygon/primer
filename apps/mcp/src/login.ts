import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';

import type {TokenStoreEntry} from './tokenStore.ts';

import { PrimerApiError } from './client.ts';
import { loadToken, refreshStoredToken, REFRESH_TIMEOUT_MS  } from './tokenStore.ts';

/**
 * Sign-in for the stdio MCP server and the `primer-mcp login` CLI: OAuth
 * authorization code + PKCE (S256) over a loopback redirect on 127.0.0.1
 * (RFC 8252). The server registers this client once, with a port-less
 * loopback callback, so any port matches. The authorization URL carries no
 * secret: the code reaches only this process, and only the PKCE verifier
 * held here redeems it.
 */

/** The fixed public client every Primer server has (migration 0015). */
export const CLIENT_ID = 'primer-mcp';
const SCOPES = 'read write share';
/** How long a started sign-in waits for the browser. */
export const LOGIN_TTL_MS = 10 * 60 * 1000;

export interface LoginTokens {
  token: string;
  prefix: string;
  refreshToken?: string;
  accessExpiresAt?: string;
  clientId: string;
}

export type LoginOutcome =
  | { status: 'approved'; tokens: LoginTokens }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'failed'; message: string };

export interface Login {
  /** Open this in a browser signed in to Primer. */
  url: string;
  /** Settles once: on the callback, on timeout, or on cancel (as expired). */
  outcome: Promise<LoginOutcome>;
  cancel: () => void;
}

// ─────────────────────────────── Internals ───────────────────────────────

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  const f = fetchImpl ?? globalThis.fetch;
  // Bind to preserve `this` for the global fetch (undici is strict).
  return ((input, init) => f(input, init)) as typeof fetch;
}

async function parseJsonBody(res: Response): Promise<unknown | null> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) return null;
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

async function postForm(
  fetchImpl: typeof fetch,
  url: string,
  body: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
      signal,
    });
  } catch (err) {
    throw new PrimerApiError('network', err instanceof Error ? err.message : String(err));
  }
}

async function failFrom(res: Response): Promise<never> {
  const parsed = (await parseJsonBody(res)) as { message?: string; error?: string; error_description?: string } | null;
  const message = parsed?.message ?? parsed?.error_description ?? parsed?.error ?? res.statusText ?? `HTTP ${res.status}`;
  throw new PrimerApiError('bad_request', message, res.status);
}

function expiryFrom(expiresIn: number | undefined): string | undefined {
  return typeof expiresIn === 'number' ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined;
}

const base64url = (b: Buffer) => b.toString('base64url');

interface ServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
}

const NO_OAUTH =
  'This Primer server does not offer sign-in for the MCP server. Update the server, or set PRIMER_API_TOKEN to a key from Primer Settings.';

async function discover(fetchImpl: typeof fetch, baseUrl: string): Promise<ServerMetadata> {
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/.well-known/oauth-authorization-server`, { redirect: 'manual' });
  } catch (err) {
    throw new PrimerApiError('network', err instanceof Error ? err.message : String(err));
  }
  if (res.status >= 500) return failFrom(res);
  const meta = res.ok ? ((await parseJsonBody(res)) as Partial<ServerMetadata> | null) : null;
  if (!meta || !meta.issuer || !meta.authorization_endpoint || !meta.token_endpoint) {
    throw new PrimerApiError('bad_request', NO_OAUTH, res.status);
  }
  return meta as ServerMetadata;
}

function page(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Primer</title><p>${message}</p>`);
}

async function exchange(
  fetchImpl: typeof fetch,
  meta: ServerMetadata,
  input: { code: string; verifier: string; redirectUri: string },
): Promise<LoginTokens> {
  const res = await postForm(fetchImpl, meta.token_endpoint, {
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirectUri,
    client_id: CLIENT_ID,
    resource: `${stripTrailingSlash(meta.issuer)}/mcp`,
  });
  if (!res.ok) return failFrom(res);
  const p = (await parseJsonBody(res)) as { access_token?: string; refresh_token?: string; expires_in?: number } | null;
  if (!p || typeof p.access_token !== 'string') {
    throw new PrimerApiError('bad_request', 'empty or invalid token response', res.status);
  }
  return {
    token: p.access_token,
    prefix: p.access_token.slice(0, 12),
    refreshToken: p.refresh_token,
    accessExpiresAt: expiryFrom(p.expires_in),
    clientId: CLIENT_ID,
  };
}

// ─────────────────────────────── Public API ───────────────────────────────

/**
 * Starts a sign-in: binds the loopback listener, then returns the URL to
 * open. The listener closes when the outcome settles.
 */
export async function startLogin(opts: {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
}): Promise<Login> {
  const fetchImpl = resolveFetch(opts.fetchImpl);
  const meta = await discover(fetchImpl, stripTrailingSlash(opts.baseUrl));

  const verifier = base64url(randomBytes(32));
  const state = base64url(randomBytes(16));
  let settle!: (o: LoginOutcome) => void;
  const outcome = new Promise<LoginOutcome>((resolve) => (settle = resolve));
  let done = false;
  let redirectUri = '';

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return page(res, 400, 'Bad request.');
    }
    if (url.pathname !== '/callback') return page(res, 404, 'Not found.');
    if (url.searchParams.get('state') !== state) {
      return page(res, 400, 'This sign-in was not started by this Primer MCP server.');
    }
    if (done) return page(res, 200, 'This sign-in is already finished. You can close this tab.');
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (error || !code) {
      page(res, 200, 'Access was not approved. You can close this tab.');
      return finish(error === 'access_denied' ? { status: 'denied' } : { status: 'failed', message: error ?? 'no code' });
    }
    done = true; // a second callback while exchanging must not redeem again
    exchange(fetchImpl, meta, { code, verifier, redirectUri }).then(
      (tokens) => {
        page(res, 200, 'Signed in to Primer. You can close this tab.');
        finish({ status: 'approved', tokens });
      },
      (err: unknown) => {
        page(res, 502, 'Sign-in failed. Return to your terminal or agent and try again.');
        finish({ status: 'failed', message: err instanceof Error ? err.message : String(err) });
      },
    );
  });

  function finish(o: LoginOutcome): void {
    done = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
    settle(o);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as { port: number };
  redirectUri = `http://127.0.0.1:${port}/callback`;
  const timer = setTimeout(() => finish({ status: 'expired' }), opts.ttlMs ?? LOGIN_TTL_MS);
  timer.unref();

  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    code_challenge: base64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    state,
    scope: SCOPES,
    resource: `${stripTrailingSlash(meta.issuer)}/mcp`,
  }).toString();

  return { url: url.toString(), outcome, cancel: () => { if (!done) finish({ status: 'expired' }); } };
}

/** Best effort: opens `url` in the default browser, printing nothing. */
export function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // No opener: the caller shows the URL.
  }
}

// ─────────────────────────── Refresh and revoke ───────────────────────────

const REFRESH_MARGIN_MS = 60_000;

async function refreshAccessToken(
  baseUrl: string,
  entry: TokenStoreEntry,
  fetchImpl: typeof fetch,
): Promise<Partial<TokenStoreEntry>> {
  const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  try {
    const res = await postForm(
      fetchImpl,
      `${baseUrl}/oauth/token`,
      { grant_type: 'refresh_token', refresh_token: entry.refreshToken ?? '', client_id: entry.clientId ?? '' },
      signal,
    );
    if (res.status === 400) {
      throw new PrimerApiError('not_authenticated', 'Session expired — run `primer_login` again.', 400);
    }
    if (!res.ok) return failFrom(res);
    const p = (await parseJsonBody(res)) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    } | null;
    if (!p || typeof p.access_token !== 'string') {
      throw new PrimerApiError('bad_request', 'empty or invalid refresh response', res.status);
    }
    return {
      token: p.access_token,
      prefix: p.access_token.slice(0, 12),
      refreshToken: p.refresh_token ?? entry.refreshToken,
      accessExpiresAt: expiryFrom(p.expires_in),
    };
  } catch (err) {
    // No answer in time: the server may have rotated the token anyway, and
    // sending it again would end the whole grant. Set it aside for logout to
    // revoke; the next call that needs a token asks for a sign-in.
    if (signal.aborted) return { refreshToken: undefined, spentRefreshToken: entry.refreshToken };
    throw err;
  }
}

/**
 * The bearer to use now. `PRIMER_API_TOKEN` wins; an OAuth entry with under a
 * minute left is refreshed (serialized across processes by the store lock).
 */
export async function resolveFreshToken(opts: {
  env: NodeJS.ProcessEnv;
  baseUrl: string;
  storePath?: string;
  fetchImpl?: typeof fetch;
}): Promise<string | undefined> {
  const envToken = opts.env.PRIMER_API_TOKEN;
  if (envToken && envToken.length > 0) return envToken;
  const entry = await loadToken(opts.baseUrl, { path: opts.storePath });
  if (!entry) return undefined;
  const stale = (e: TokenStoreEntry): boolean =>
    e.kind === 'oauth' &&
    !!e.refreshToken &&
    !!e.accessExpiresAt &&
    Date.parse(e.accessExpiresAt) - Date.now() < REFRESH_MARGIN_MS;
  if (!stale(entry)) return entry.token;
  const baseUrl = stripTrailingSlash(opts.baseUrl);
  const fetchImpl = resolveFetch(opts.fetchImpl);
  const fresh = await refreshStoredToken(
    opts.baseUrl,
    stale,
    (current) => refreshAccessToken(baseUrl, current, fetchImpl),
    { path: opts.storePath },
  );
  return fresh?.token;
}

/** RFC 7009: revokes one token; a refresh token takes its rotation family. */
export async function revokeOAuthToken(opts: {
  baseUrl: string;
  token: string;
  clientId?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const res = await postForm(resolveFetch(opts.fetchImpl), `${stripTrailingSlash(opts.baseUrl)}/oauth/revoke`, {
    token: opts.token,
    client_id: opts.clientId ?? '',
  });
  if (!res.ok) await failFrom(res);
}
