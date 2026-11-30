import { createHash, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { AppVariables } from '../app.ts';
import type { UserResolver } from '../auth/resolver.ts';
import { tokenScopes } from '../auth/scopes.ts';
import { hubPermissions, liveAccess, LIVE_BRANCHES, type LiveBranch } from '../live/access.ts';
import { hubRoom, INTERNAL_HEADER } from '../live/hub-client.ts';

export const INTERNAL_PERMISSIONS_PATH = '/internal/live/permissions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time; closed when PRIMER_INTERNAL_SECRET is unset. */
function isInternal(presented: string | undefined): boolean {
  const secret = process.env.PRIMER_INTERNAL_SECRET;
  if (!secret || !presented) return false;
  return timingSafeEqual(digest(presented), digest(secret));
}

/** The browser-facing origin: AUTH_BASE_URL in deployments, else the request's own. */
function publicOrigin(requestUrl: string): URL {
  return new URL(process.env.AUTH_BASE_URL || new URL(requestUrl).origin);
}

export function registerLiveRoutes(app: Hono<{ Variables: AppVariables }>, deps: { resolver: UserResolver }): void {
  /**
   * y/hub's auth plugin asks here, server to server, about the end user whose
   * cookie or Authorization header it forwards. Without `documentId` the
   * answer is who they are; with it, also their y/hub permission object for
   * that document and `branch` (main by default; null: no access). The auth middleware skips this path:
   * the internal secret authenticates the caller, then the forwarded
   * credential goes through Primer's normal resolver chain here.
   */
  app.get(INTERNAL_PERMISSIONS_PATH, async (c) => {
    if (!isInternal(c.req.header(INTERNAL_HEADER))) return c.json({ error: 'unauthenticated' }, 401);

    const user = await deps.resolver(c);
    if (!user) return c.json({ userid: null, permissions: null }, 200);

    const documentId = c.req.query('documentId');
    if (documentId === undefined) return c.json({ userid: user.id }, 200);
    if (!UUID_RE.test(documentId)) return c.json({ userid: user.id, permissions: null }, 200);

    // The branch y/hub is asking about (main when omitted); an unknown one has no access.
    const branch = c.req.query('branch') ?? 'main';
    if (!(LIVE_BRANCHES as readonly string[]).includes(branch)) return c.json({ userid: user.id, permissions: null }, 200);

    const access = await liveAccess(user, c.get('authMethod'), tokenScopes(c), documentId);
    return c.json({ userid: user.id, permissions: hubPermissions(access, branch as LiveBranch) }, 200);
  });

  /** Where the browser's live editor connects for this document. */
  app.get('/api/documents/:docId/live', async (c) => {
    const documentId = c.req.param('docId');
    if (!UUID_RE.test(documentId)) return c.json({ error: 'not_found' }, 404);
    const access = await liveAccess(c.get('user'), c.get('authMethod'), tokenScopes(c), documentId);
    if (access === 'none') return c.json({ error: 'not_found' }, 404);

    const origin = publicOrigin(c.req.url);
    const hubBase = new URL('/hub/api', origin);
    const wsBase = new URL(hubBase);
    wsBase.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    return c.json(
      {
        // @y/websocket connects to `${wsUrl}/${room}`.
        wsUrl: `${wsBase.href}/ws/v1`,
        room: hubRoom(documentId),
        // BlockNote's YHub version storage: baseUrl.
        historyUrl: hubBase.href,
      },
      200,
    );
  });
}
