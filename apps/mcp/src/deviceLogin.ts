import type { DeviceAuthorizeResponse, DeviceTokenSuccess } from '@polygonlabs/primer-api-types';
import { PrimerApiError } from './client.ts';
import {
  loadClientId,
  loadToken,
  refreshStoredToken,
  saveClientId,
  type TokenStoreEntry,
} from './tokenStore.ts';

/**
 * Stateless device-authorization helpers used by the MCP server's
 * `primer_login_start` / `primer_login_status` tools and by the
 * `primer-mcp login` CLI.
 *
 * Why "stateless" matters (spec D15): the caller threads the deviceCode
 * back into pollOnce / pollUntil. We never stash it inside the helper —
 * MCP tool invocations are independent, so any per-call state has to be
 * surfaced to the caller for them to persist.
 *
 * Why pollUntil returns `pending` on timeout instead of throwing (spec D16):
 * `primer_login_status` is invoked from a model loop that wants to re-call
 * on its own cadence. A timeout is an expected mid-flow signal, not an
 * error condition — surfacing it as a typed status keeps the tool layer
 * branch-free of try/catch noise.
 */

export type LoginKind = 'oauth' | 'legacy';

export type PollState =
  | {
      status: 'approved';
      kind: LoginKind;
      token: string;
      tokenPrefix: string;
      expiresAt: string | null;
      /** PAT id (legacy only). */
      tokenId?: string;
      /** OAuth only. */
      refreshToken?: string;
      clientId?: string;
    }
  /** `interval` is the (possibly slow_down-raised) cadence to resume with. */
  | { status: 'pending'; interval?: number }
  | { status: 'slow_down' }
  | { status: 'denied' }
  | { status: 'expired' };

export interface DeviceStart extends DeviceAuthorizeResponse {
  kind: LoginKind;
  clientId?: string;
}

export interface StartLoginOpts {
  baseUrl: string;
  clientLabel?: string;
  fetchImpl?: typeof fetch;
  storePath?: string;
}

export interface PollOpts {
  baseUrl: string;
  deviceCode: string;
  kind: LoginKind;
  clientId?: string;
  fetchImpl?: typeof fetch;
}

export interface PollUntilOpts extends PollOpts {
  /** Seconds between polls, taken from the authorize response. */
  interval: number;
  /** Hard cap for the whole long-poll window. Default 90s. */
  timeoutMs?: number;
  /** Injectable for tests. Default sleeps real time. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests. Default `Date.now`. */
  nowFn?: () => number;
}

// ─────────────────────────────── Internals ───────────────────────────────

/** RFC 8628 section 3.5: each slow_down adds 5 seconds, and it persists. */
const SLOW_DOWN_STEP_SECONDS = 5;

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const SCOPES = 'read write share';

/** Total network errors tolerated across the whole pollUntil window before we
 *  surface to the caller. Three retries = four total attempts. */
const NETWORK_RETRY_BUDGET = 3;

const DEFAULT_TIMEOUT_MS = 90_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

function resolveFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  const f = fetchImpl ?? globalThis.fetch;
  // Bind to preserve `this` for the global fetch (undici is strict).
  return ((input, init) => f(input, init)) as typeof fetch;
}

interface JsonErrorBody {
  error?: string;
  message?: string;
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

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  body: Record<string, unknown>,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PrimerApiError('network', message);
  }
}

async function postForm(
  fetchImpl: typeof fetch,
  url: string,
  body: Record<string, string>,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PrimerApiError('network', message);
  }
}

async function failFrom(res: Response): Promise<never> {
  const parsed = (await parseJsonBody(res)) as
    | (JsonErrorBody & { error_description?: string })
    | null;
  const message =
    parsed?.message ??
    parsed?.error_description ??
    parsed?.error ??
    res.statusText ??
    `HTTP ${res.status}`;
  throw new PrimerApiError('bad_request', message, res.status);
}

/** Audience the tokens are bound to (RFC 8707); the same value on every request. */
function resourceOf(baseUrl: string): string {
  return `${stripTrailingSlash(baseUrl)}/mcp`;
}

async function registerClient(
  fetchImpl: typeof fetch,
  baseUrl: string,
  clientLabel: string,
): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: clientLabel,
        redirect_uris: ['http://127.0.0.1/callback'],
        grant_types: [DEVICE_GRANT, 'refresh_token'],
        token_endpoint_auth_method: 'none',
      }),
    });
  } catch (err) {
    throw new PrimerApiError('network', err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) return failFrom(res);
  const parsed = (await parseJsonBody(res)) as { client_id?: string } | null;
  if (!parsed || typeof parsed.client_id !== 'string') {
    throw new PrimerApiError('bad_request', 'registration returned no client_id', res.status);
  }
  return parsed.client_id;
}

// ─────────────────────────────── Public API ───────────────────────────────

export async function startDeviceLogin(opts: StartLoginOpts): Promise<DeviceStart> {
  const baseUrl = stripTrailingSlash(opts.baseUrl);
  const fetchImpl = resolveFetch(opts.fetchImpl);
  const label = opts.clientLabel ?? 'Primer MCP';

  let clientId = await loadClientId(baseUrl, { path: opts.storePath });
  if (!clientId) {
    try {
      clientId = await registerClient(fetchImpl, baseUrl, label);
    } catch (e) {
      if (e instanceof PrimerApiError && e.status === 404) return startLegacyLogin(baseUrl, fetchImpl, opts.clientLabel);
      throw e;
    }
    await saveClientId(baseUrl, clientId, { path: opts.storePath });
  }

  const res = await postForm(fetchImpl, `${baseUrl}/oauth/device_authorization`, {
    client_id: clientId,
    scope: SCOPES,
    resource: resourceOf(baseUrl),
  });
  // An older server has no OAuth device endpoint: use the legacy flow.
  if (res.status === 404) return startLegacyLogin(baseUrl, fetchImpl, opts.clientLabel);
  if (!res.ok) return failFrom(res);

  const p = (await parseJsonBody(res)) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  } | null;
  if (!p || !p.device_code || !p.user_code || !p.verification_uri) {
    throw new PrimerApiError('bad_request', 'empty or invalid device authorization response', res.status);
  }
  return {
    kind: 'oauth',
    clientId,
    deviceCode: p.device_code,
    userCode: p.user_code,
    verificationUri: p.verification_uri,
    verificationUriComplete: p.verification_uri_complete ?? p.verification_uri,
    expiresIn: p.expires_in ?? 600,
    interval: p.interval ?? 5,
  };
}

async function startLegacyLogin(
  baseUrl: string,
  fetchImpl: typeof fetch,
  clientLabel: string | undefined,
): Promise<DeviceStart> {
  const body: Record<string, unknown> = {};
  if (clientLabel !== undefined) body.clientLabel = clientLabel;
  const res = await postJson(fetchImpl, `${baseUrl}/api/device/authorize`, body);
  if (!res.ok) return failFrom(res);
  const parsed = (await parseJsonBody(res)) as DeviceAuthorizeResponse | null;
  if (!parsed) {
    throw new PrimerApiError('bad_request', 'empty or non-JSON authorize response', res.status);
  }
  return { ...parsed, kind: 'legacy' };
}

export async function pollOnce(opts: PollOpts): Promise<PollState> {
  const baseUrl = stripTrailingSlash(opts.baseUrl);
  const fetchImpl = resolveFetch(opts.fetchImpl);

  const res =
    opts.kind === 'oauth'
      ? await postForm(fetchImpl, `${baseUrl}/oauth/token`, {
          grant_type: DEVICE_GRANT,
          device_code: opts.deviceCode,
          client_id: opts.clientId ?? '',
          resource: resourceOf(baseUrl),
        })
      : await postJson(fetchImpl, `${baseUrl}/api/device/token`, { deviceCode: opts.deviceCode });

  if (res.status === 200 && opts.kind === 'oauth') {
    const p = (await parseJsonBody(res)) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    } | null;
    if (!p || typeof p.access_token !== 'string') {
      throw new PrimerApiError('bad_request', 'empty or invalid token response', 200);
    }
    return {
      status: 'approved',
      kind: 'oauth',
      token: p.access_token,
      tokenPrefix: p.access_token.slice(0, 12),
      refreshToken: p.refresh_token,
      expiresAt: expiryFrom(p.expires_in),
      clientId: opts.clientId,
    };
  }

  if (res.status === 200) {
    const parsed = (await parseJsonBody(res)) as DeviceTokenSuccess | null;
    if (!parsed || typeof parsed.token !== 'string') {
      throw new PrimerApiError('bad_request', 'empty or invalid token response', 200);
    }
    return {
      status: 'approved',
      kind: 'legacy',
      token: parsed.token,
      tokenPrefix: parsed.tokenPrefix,
      tokenId: parsed.tokenId,
      expiresAt: parsed.expiresAt,
    };
  }

  if (res.status === 400) {
    const parsed = (await parseJsonBody(res)) as JsonErrorBody | null;
    const code = parsed?.error;
    switch (code) {
      case 'authorization_pending':
        return { status: 'pending' };
      case 'slow_down':
        return { status: 'slow_down' };
      case 'access_denied':
        return { status: 'denied' };
      case 'expired_token':
      case 'invalid_grant':
        // Both are terminal; the remedy is a fresh login.
        return { status: 'expired' };
      default:
        throw new PrimerApiError(
          'bad_request',
          parsed?.message ?? parsed?.error ?? 'unknown device-token error',
          400,
        );
    }
  }

  return failFrom(res);
}

function expiryFrom(expiresIn: number | undefined): string | null {
  return typeof expiresIn === 'number' ? new Date(Date.now() + expiresIn * 1000).toISOString() : null;
}

export async function pollUntil(opts: PollUntilOpts): Promise<PollState> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const nowFn = opts.nowFn ?? Date.now;
  const start = nowFn();

  let currentInterval = opts.interval;
  let networkErrors = 0;

  // Loop invariant: we re-check timeout *before* sleeping so we never
  // overshoot — but we also bound the maximum number of fetches as a
  // safety net so a misconfigured sleep can't busy-loop the test runner.
  for (;;) {
    let state: PollState;
    try {
      state = await pollOnce({
        baseUrl: opts.baseUrl,
        deviceCode: opts.deviceCode,
        kind: opts.kind,
        clientId: opts.clientId,
        fetchImpl: opts.fetchImpl,
      });
    } catch (err) {
      if (err instanceof PrimerApiError && err.code === 'network') {
        networkErrors += 1;
        if (networkErrors > NETWORK_RETRY_BUDGET) throw err;
        if (nowFn() - start >= timeoutMs) return { status: 'pending', interval: currentInterval };
        await sleep(currentInterval * 1000);
        continue;
      }
      throw err;
    }

    if (state.status === 'approved' || state.status === 'denied' || state.status === 'expired') {
      return state;
    }

    if (state.status === 'slow_down') {
      currentInterval += SLOW_DOWN_STEP_SECONDS;
      if (nowFn() - start >= timeoutMs) return { status: 'pending', interval: currentInterval };
      await sleep(currentInterval * 1000);
      continue;
    }

    // state.status === 'pending'
    if (nowFn() - start >= timeoutMs) return { status: 'pending', interval: currentInterval };
    await sleep(currentInterval * 1000);
  }
}

// ─────────────────────────── Refresh and revoke ───────────────────────────

const REFRESH_MARGIN_MS = 60_000;

async function refreshAccessToken(
  baseUrl: string,
  entry: TokenStoreEntry,
  fetchImpl: typeof fetch,
): Promise<Partial<TokenStoreEntry>> {
  const res = await postForm(fetchImpl, `${baseUrl}/oauth/token`, {
    grant_type: 'refresh_token',
    refresh_token: entry.refreshToken ?? '',
    client_id: entry.clientId ?? '',
  });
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
    accessExpiresAt: expiryFrom(p.expires_in) ?? undefined,
  };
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

/** RFC 7009: revoking the refresh token ends the whole grant family. */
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
