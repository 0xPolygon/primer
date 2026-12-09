import { createHash, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { AppVariables } from '../app.ts';
import type { UserResolver } from '../auth/resolver.ts';
import { tokenScopes } from '../auth/scopes.ts';
import { hubPermissions, liveAccess, LIVE_BRANCHES, type LiveBranch } from '../live/access.ts';
import { noteLiveConnection, presentOn } from '../live/connections.ts';
import type { PresenceResponse } from '@polygonlabs/primer-api-types';
import { credentialHashOf } from '../auth/revocation.ts';
import { sessionProvenance } from '../lib/provenance.ts';
import { bodyLimit } from 'hono/body-limit';
import { decodeAny } from 'lib0/buffer';
import { hubRoom, INTERNAL_HEADER, restoreToVersion, type RestoreRequest } from '../live/hub-client.ts';
import { logger } from '../logger.ts';
import { attributionFor } from '../live/service.ts';

export const INTERNAL_PERMISSIONS_PATH = '/internal/live/permissions';

// Lowercase only: y/hub keys rooms by the exact string, so one document must
// have one spelling (Postgres would accept any casing).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Constant-time; closed when PRIMER_INTERNAL_SECRET is unset. */
function isInternal(presented: string | undefined): boolean {
  const secret = process.env.PRIMER_INTERNAL_SECRET;
  if (!secret || !presented) return false;
  return timingSafeEqual(digest(presented), digest(secret));
}

/** BlockNote's restore body (lib0 any-encoded), if it is only a time range and/or content ids. */
function parseRestore(raw: Uint8Array): RestoreRequest | null {
  let body: unknown;
  try {
    body = decodeAny(raw);
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const out: RestoreRequest = {};
  for (const [key, value] of Object.entries(body)) {
    if ((key === 'from' || key === 'to') && Number.isSafeInteger(value) && (value as number) >= 0) out[key] = value as number;
    else if (key === 'contentIds' && value instanceof Uint8Array) out.contentIds = value;
    else return null;
  }
  return out.from !== undefined || out.to !== undefined || out.contentIds !== undefined ? out : null;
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

    const resolved = await deps.resolver(c);
    if (!resolved) return c.json({ userid: null, permissions: null }, 200);
    const user = { ...resolved, via: resolved.via ?? sessionProvenance(resolved.id) };

    const documentId = c.req.query('documentId');
    if (documentId === undefined) return c.json({ userid: user.id }, 200);
    if (!UUID_RE.test(documentId)) return c.json({ userid: user.id, permissions: null }, 200);

    // The branch y/hub is asking about (main when omitted); an unknown one has no access.
    const branch = c.req.query('branch') ?? 'main';
    if (!(LIVE_BRANCHES as readonly string[]).includes(branch)) return c.json({ userid: user.id, permissions: null }, 200);

    const authMethod = c.get('authMethod');
    const access = await liveAccess(user, authMethod, tokenScopes(c), documentId);
    if (access !== 'none') {
      // Remember who has a socket here, so logout or revoking this token can
      // have y/hub recheck (and close) it. A failed write must not refuse the
      // socket, but then a revocation would miss it: fail the check instead
      // (y/hub answers a retryable 503 and the client reconnects).
      // An OAuth grant's id too, so revoking the grant (every token it holds) finds the socket.
      const credentialHash = authMethod === 'bearer' ? (credentialHashOf(c.req.header('authorization')) ?? '') : '';
      const authorization = c.get('authorization');
      const grantId = authorization?.kind === 'oauth_grant' ? authorization.id : null;
      await noteLiveConnection(user.id, documentId, credentialHash, grantId, authMethod === 'bearer' ? user.via : null);
    }
    return c.json({ userid: user.id, permissions: hubPermissions(access, branch as LiveBranch, authMethod === 'bearer') }, 200);
  });

  /** Where the browser's live editor connects for this document. */
  app.get('/api/documents/:docId/live', async (c) => {
    const documentId = c.req.param('docId');
    if (!UUID_RE.test(documentId)) return c.json({ error: 'not_found' }, 404);
    const access = await liveAccess(c.get('user'), c.get('authMethod'), tokenScopes(c), documentId);
    if (access === 'none') return c.json({ error: 'not_found' }, 404);

    // Same-origin paths: the browser resolves them against its own page, so
    // they hold behind any proxy without knowing the public origin.
    return c.json(
      {
        // @y/websocket connects to `${wsUrl}/${room}`.
        wsUrl: '/hub/api/ws/v1',
        room: hubRoom(documentId),
        // BlockNote's YHub version storage: baseUrl.
        historyUrl: '/hub/api',
      },
      200,
    );
  });

  /**
   * An open live document's heartbeat (every PRESENCE_HEARTBEAT_MS): the
   * caller is in it now. Answers with everyone else who is, people and
   * agents, which the editor's header and the library show.
   */
  app.post('/api/documents/:docId/presence', async (c) => {
    const documentId = c.req.param('docId');
    if (!UUID_RE.test(documentId)) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const access = await liveAccess(user, c.get('authMethod'), tokenScopes(c), documentId);
    if (access === 'none') return c.json({ error: 'not_found' }, 404);
    await noteLiveConnection(user.id, documentId, '', null, null);
    const body: PresenceResponse = { present: (await presentOn([documentId], user.id)).get(documentId) ?? [] };
    return c.json(body, 200);
  });

  /**
   * "Restore this version" from BlockNote's version sidebar. The browser
   * reaches y/hub's other history routes through the /hub/ proxy, but this
   * one comes here (the proxy routes it to Primer): y/hub can't tell a
   * restore from an attribution-filtered rollback, so Primer lets owners and
   * editors restore by time range and content ids only, and keeps run undo
   * (rollback by attribution) to itself.
   */
  app.post(
    '/hub/api/rollback/v1/:org/:docId',
    // A restore names a time range and content ids: small.
    bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: 'too_large' }, 413) }),
    async (c) => {
      const documentId = c.req.param('docId');
      if (c.req.param('org') !== (process.env.HUB_ORG || 'primer') || !UUID_RE.test(documentId)) return c.json({ error: 'not_found' }, 404);
      const access = await liveAccess(c.get('user'), c.get('authMethod'), tokenScopes(c), documentId);
      if (access === 'none') return c.json({ error: 'not_found' }, 404);
      if (access !== 'write') return c.json({ error: 'forbidden' }, 403);
      const restore = parseRestore(new Uint8Array(await c.req.arrayBuffer()));
      if (!restore) return c.json({ error: 'invalid_body', message: 'A restore takes from, to and contentIds only.' }, 400);
      try {
        await restoreToVersion(documentId, restore, attributionFor(c.get('user')));
      } catch (err) {
        logger.warn({ err, documentId }, 'live: restore failed');
        return c.json({ error: 'restore_failed' }, 502);
      }
      return c.body(null, 200);
    },
  );
}
