import { createHash, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import type { Context } from 'hono';
import type { ApiTokenScope } from '@polygonlabs/primer-api-types';
import type { AppVariables, AuthUser } from '../app.ts';
import type { UserResolver } from './resolver.ts';
import { sql as pg } from '../db/client.ts';
import { logger } from '../logger.ts';
import { recheckAccess as recheckLiveDoc } from '../live/hub-client.ts';
import { forgetCredential, liveDocumentsOf } from '../live/connections.ts';

// Long-lived connections (live-sync sockets, event streams) authenticate once
// and then stay open. Event streams register here; live-sync sockets live on
// y/hub, which rechecks per document, so live_connections remembers the
// documents each credential opened. Everything here keeps them honest: they
// can re-resolve their credentials, and every handler that removes
// credentials or access rechecks the affected ones at once, on every replica
// (Postgres NOTIFY). Streams also re-resolve on each keepalive tick, which
// bounds a missed notification.

/** Who opened a connection, resolved from its request headers. */
export type ResolvedAuth = {
  user: AuthUser;
  authMethod: 'bearer' | 'cookie' | 'mock';
  scopes?: readonly ApiTokenScope[];
  /** sha-256 hex of the bearer token (how PATs and OAuth access tokens are
   *  stored), so revoking that token finds this connection. */
  credentialHash?: string;
};

/** sha-256 hex of a `Bearer` header's token. */
export function credentialHashOf(header: string | null | undefined): string | undefined {
  if (!header?.startsWith('Bearer ')) return undefined;
  return createHash('sha256').update(header.slice('Bearer '.length).trim(), 'utf8').digest('hex');
}

/**
 * Runs Primer's resolver chain against request headers, through a minimal
 * stand-in for the Hono context the resolvers read (`req.header`) and write
 * (`set('authMethod' | 'tokenScopes')`).
 */
export async function resolveFromHeaders(
  resolver: UserResolver,
  headers: Headers,
  /** A recheck only validates: it must not slide the session's expiry, or an
   *  idle open connection would keep a session alive forever. */
  opts: { validateOnly?: boolean } = {},
): Promise<ResolvedAuth | null> {
  const vars = new Map<string, unknown>();
  if (opts.validateOnly) vars.set('validateOnly', true);
  const shim = {
    req: { header: (name: string) => headers.get(name) ?? undefined },
    set: (key: string, value: unknown) => void vars.set(key, value),
    get: (key: string) => vars.get(key),
  } as unknown as Context<{ Variables: AppVariables }>;
  const resolved = await resolver(shim);
  if (!resolved) return null;
  const authMethod = (vars.get('authMethod') as ResolvedAuth['authMethod'] | undefined) ?? 'cookie';
  const auth: ResolvedAuth = { user: resolved as AuthUser, authMethod };
  const scopes = vars.get('tokenScopes') as readonly ApiTokenScope[] | undefined;
  if (scopes) auth.scopes = scopes;
  if (authMethod === 'bearer') auth.credentialHash = credentialHashOf(headers.get('authorization'));
  return auth;
}

/** Which open connections to recheck: those on a document, of a user,
 *  opened with one bearer credential (its sha-256 hex), or through one OAuth
 *  grant. */
export type AccessMatch =
  | { documentId: string }
  | { userId: string }
  | { credentialHash: string }
  | { grantId: string };

/** What a watched connection is keyed by. */
export type AccessKey = { userId: string; credentialHash?: string; documentId?: string; grantId?: string };

/** Live documents rechecked at once (each call is a bounded request to y/hub). */
const RECHECK_BATCH = 20;

const watchers = new Set<{ key: AccessKey; recheck: () => void }>();
const matchers = new Set<(match: AccessMatch) => Promise<void>>();

/** Registers one open connection (an event stream). `recheck` re-resolves its
 *  credentials and re-authorises it, closing it when either fails; it must
 *  not throw. Returns the unregister function. */
export function watchAccess(key: AccessKey, recheck: () => void): () => void {
  const entry = { key, recheck };
  watchers.add(entry);
  return () => void watchers.delete(entry);
}

/** Registers a component that rechecks its own connections by match. */
export function onAccessRecheck(fn: (match: AccessMatch) => Promise<void>): () => void {
  matchers.add(fn);
  return () => void matchers.delete(fn);
}

function matches(key: AccessKey, match: AccessMatch): boolean {
  if ('documentId' in match) return key.documentId !== undefined && key.documentId === match.documentId;
  if ('userId' in match) return key.userId === match.userId;
  if ('grantId' in match) return key.grantId !== undefined && key.grantId === match.grantId;
  return key.credentialHash !== undefined && key.credentialHash === match.credentialHash;
}

function isAccessMatch(v: unknown): v is AccessMatch {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return ['documentId', 'userId', 'credentialHash', 'grantId'].some((k) => typeof o[k] === 'string' && o[k] !== '');
}

async function recheckLocal(match: AccessMatch): Promise<void> {
  for (const watcher of watchers) if (matches(watcher.key, match)) watcher.recheck();
  try {
    await Promise.all([...matchers].map((fn) => fn(match)));
  } catch (err) {
    logger.warn({ error: String(err) }, 'recheck after an access change failed');
  }
}

/**
 * Live-document sockets live on y/hub (shared by every replica), which
 * rechecks by document: a user's, a token's or a grant's revocation rechecks
 * every document it opened a socket on (live_connections), so the dead
 * credential loses them now. Run once, by the replica that made the change.
 */
async function recheckLiveSockets(match: AccessMatch): Promise<void> {
  try {
    const documentIds = 'documentId' in match ? [match.documentId] : await liveDocumentsOf(match);
    let allRechecked = true;
    for (let i = 0; i < documentIds.length; i += RECHECK_BATCH) {
      const done = await Promise.all(documentIds.slice(i, i + RECHECK_BATCH).map((id) => recheckLiveDoc(id)));
      if (done.includes(false)) allRechecked = false;
    }
    // A failed recheck keeps the credential's documents, so a later recheck still finds them.
    if (allRechecked && ('credentialHash' in match || 'grantId' in match)) await forgetCredential(match);
  } catch (err) {
    logger.warn({ error: String(err) }, 'live socket recheck after an access change failed');
  }
}

const CHANNEL = 'primer_access';
/** Tags this replica's own notifications so its listener skips them. */
const REPLICA = randomUUID();

/**
 * Called by every handler that removes credentials or access. Matching
 * connections here recheck at once; other replicas hear it over NOTIFY.
 * Never throws: the change it follows has already been made.
 */
export async function recheckAccess(match: AccessMatch): Promise<void> {
  await Promise.all([recheckLocal(match), recheckLiveSockets(match)]);
  try {
    await pg`SELECT pg_notify(${CHANNEL}, ${JSON.stringify({ ...match, origin: REPLICA })})`;
  } catch (err) {
    // Other replicas still close it on their next keepalive re-resolve.
    logger.warn({ error: String(err) }, 'access recheck notify failed');
  }
}

/**
 * LISTENs for rechecks from other replicas on its own connection, and
 * reconnects with backoff (1 s, doubling to 30 s). After a reconnect every
 * local connection rechecks, since notifications sent meanwhile are lost.
 * Returns the stop function; `ready` resolves once the first LISTEN holds.
 */
export function startAccessListener(): (() => void) & { ready: Promise<void> } {
  let stopped = false;
  let client: postgres.Sql | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  let connectedOnce = false;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const onNotify = (payload: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if ((parsed as { origin?: unknown })?.origin === REPLICA || !isAccessMatch(parsed)) return;
    void recheckLocal(parsed);
  };

  const retry = (own: postgres.Sql) => {
    if (stopped || client !== own) return;
    client = null;
    void own.end({ timeout: 0 }).catch(() => undefined);
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30_000);
  };

  const connect = async () => {
    if (stopped) return;
    const url = process.env.DATABASE_URL;
    if (!url) return;
    // `onnotify` is postgres.js's (untyped) hook for notifications on a
    // connection we LISTEN on ourselves, so we own reconnects.
    const options = {
      max: 1,
      max_lifetime: null,
      onnotify: (channel: string, payload: string) => {
        if (channel === CHANNEL) onNotify(payload);
      },
      onclose: () => retry(own),
    } as postgres.Options<Record<string, never>>;
    const own: postgres.Sql = postgres(url, options);
    client = own;
    try {
      await own.unsafe(`LISTEN ${CHANNEL}`);
    } catch (err) {
      logger.warn({ error: String(err) }, 'access listener could not LISTEN; retrying');
      retry(own);
      return;
    }
    if (stopped) return;
    delay = 1000;
    if (connectedOnce) for (const w of watchers) w.recheck();
    connectedOnce = true;
    markReady();
  };

  void connect();
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    const own = client;
    client = null;
    if (own) void own.end({ timeout: 0 }).catch(() => undefined);
  };
  return Object.assign(stop, { ready });
}

/** What a connection was opened with: its user, how it authenticated and (for
 *  bearer) which token. A recheck must resolve to the same credential, or a
 *  revoked token would fall through to a cookie on the same request. */
export type OpenedWith = Pick<ResolvedAuth, 'authMethod' | 'credentialHash'> & { userId: string };

/** The recheck of `opened` against `headers`: the fresh resolution when it is
 *  still the same user and credential (not revoked, expired or signed out),
 *  else null. Validation only: never slides the session. */
export async function resolveAgain(resolver: UserResolver, headers: Headers, opened: OpenedWith): Promise<ResolvedAuth | null> {
  const again = await resolveFromHeaders(resolver, headers, { validateOnly: true });
  const same =
    again !== null &&
    again.user.id === opened.userId &&
    again.authMethod === opened.authMethod &&
    again.credentialHash === opened.credentialHash;
  return same ? again : null;
}

/** True while `headers` still resolve to the credential `opened` was made with, and it still holds `scope`. */
export async function stillResolves(
  resolver: UserResolver,
  headers: Headers,
  opened: OpenedWith,
  scope: ApiTokenScope,
): Promise<boolean> {
  const again = await resolveAgain(resolver, headers, opened);
  return again !== null && (again.scopes === undefined || again.scopes.includes(scope));
}
