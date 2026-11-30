import type { Context } from 'hono';
import type { ApiTokenScope } from '@polygonlabs/primer-api-types';
import type { AppVariables, AuthUser } from '../app.ts';
import type { UserResolver } from './resolver.ts';
import { logger } from '../logger.ts';
import { recheckAccess as recheckLiveDoc } from '../live/hub-client.ts';
import { forgetCredential, hashBearer, liveDocumentsOf } from '../live/connections.ts';

// Long-lived connections (live-sync sockets, event streams) authenticate once
// and then stay open. Event streams register here; live-sync sockets live on
// y/hub, which rechecks per document, so live_connections remembers the
// documents each credential opened. Everything here keeps them honest: they can re-resolve
// their credentials, and every handler that removes credentials or access
// rechecks the affected ones at once.

/** Who opened a connection, resolved from its request headers. */
export type ResolvedAuth = {
  user: AuthUser;
  authMethod: 'bearer' | 'cookie' | 'mock';
  scopes?: readonly ApiTokenScope[];
  /** sha-256 hex of the bearer token (how PATs and OAuth access tokens are
   *  stored), so revoking that token finds this connection. */
  credentialHash?: string;
};

/**
 * Runs Primer's resolver chain (OAuth, PAT, session or mock, and the proxy
 * resolver when configured) against request headers, through a minimal stand-in
 * for the Hono context the resolvers read (`req.header`) and write
 * (`set('authMethod' | 'tokenScopes')`).
 */
export async function resolveFromHeaders(
  resolver: UserResolver,
  headers: Headers,
  /** A recheck only validates: it must not slide the session's expiry, or an
   *  idle open socket would keep a session alive forever. */
  opts: { validateOnly?: boolean } = {},
): Promise<ResolvedAuth | null> {
  const vars = new Map<string, unknown>();
  if (opts.validateOnly) vars.set('validateOnly', true);
  const shim = {
    req: { header: (name: string) => headers.get(name) ?? undefined },
    set: (key: string, value: unknown) => void vars.set(key, value),
    get: (key: string) => vars.get(key),
  } as unknown as Context<{ Variables: AppVariables }>;
  const user = await resolver(shim);
  if (!user) return null;
  const authMethod = (vars.get('authMethod') as ResolvedAuth['authMethod'] | undefined) ?? 'cookie';
  const auth: ResolvedAuth = { user, authMethod };
  const scopes = vars.get('tokenScopes') as readonly ApiTokenScope[] | undefined;
  if (scopes) auth.scopes = scopes;
  const bearer = headers.get('authorization');
  if (authMethod === 'bearer' && bearer?.startsWith('Bearer ')) {
    auth.credentialHash = hashBearer(bearer.slice('Bearer '.length));
  }
  return auth;
}

/** Which open connections to recheck: those on a document, those of a user,
 *  or those opened with one bearer credential (its sha-256 hex). */
export type AccessMatch = { documentId: string } | { userId: string } | { credentialHash: string };

/** What a watched connection is keyed by. */
export type AccessKey = { userId: string; credentialHash?: string; documentId?: string };

/** Live documents rechecked at once (each call is a bounded request to y/hub). */
const RECHECK_BATCH = 20;

const watchers = new Set<{ key: AccessKey; recheck: () => void }>();

/** Registers one open connection (an event stream). `recheck` re-resolves its
 *  credentials and re-authorises it, closing it when either fails. */
export function watchAccess(key: AccessKey, recheck: () => void): () => void {
  const entry = { key, recheck };
  watchers.add(entry);
  return () => void watchers.delete(entry);
}

function matches(key: AccessKey, match: AccessMatch): boolean {
  if ('documentId' in match) return key.documentId === match.documentId;
  if ('userId' in match) return key.userId === match.userId;
  return key.credentialHash === match.credentialHash;
}

/**
 * Called by every handler that removes credentials or access: token and
 * agent-token revocation, OAuth revocation, logout, collaborator removal or
 * role change, visibility change, deletion. Matching connections recheck at
 * once; those that lost access close. Never throws: the change it follows has
 * already been made.
 */
export async function recheckAccess(match: AccessMatch): Promise<void> {
  for (const watcher of watchers) if (matches(watcher.key, match)) watcher.recheck();
  // Live-document sockets live on y/hub, which rechecks by document: a user's
  // or a token's revocation rechecks every document that credential opened a
  // socket on (live_connections), so the dead credential loses them now.
  const documentIds = 'documentId' in match ? [match.documentId] : await liveDocumentsOf(match).catch(() => []);
  for (let i = 0; i < documentIds.length; i += RECHECK_BATCH) {
    await Promise.all(documentIds.slice(i, i + RECHECK_BATCH).map((id) => recheckLiveDoc(id)));
  }
  if ('credentialHash' in match) await forgetCredential(match.credentialHash).catch(() => undefined);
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

/** True while `headers` still resolve to the credential `opened` was made with. */
export async function stillResolves(resolver: UserResolver, headers: Headers, opened: OpenedWith): Promise<boolean> {
  return (await resolveAgain(resolver, headers, opened)) !== null;
}
