import type { Context, MiddlewareHandler } from 'hono';
import type { ApiTokenScope } from '@polygonlabs/primer-api-types';
import { bundleOf, expandBundles, DEFAULT_CONSENT, isApiTokenScope, LEGACY_FULL_ACCESS } from '@polygonlabs/primer-api-types';
import type { AppVariables } from '../app.ts';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * A route a bearer (API key or OAuth grant) may call, and the scope it needs.
 * `scope: null` means any bearer may call it (identity, the MCP transport,
 * which gates each tool by scope itself — see mcp/transport.ts — and routes
 * whose handler limits a bearer to its own credential).
 *
 * Patterns use Hono's `:param` syntax and must match the registered route
 * exactly; scopes.test.ts fails if a registered route is in neither this
 * table nor SESSION_ONLY, so a new route is unreachable with a bearer until
 * someone decides which scope it belongs to.
 */
export interface ScopedRoute {
  method: Method;
  path: string;
  scope: ApiTokenScope | null;
}

export const ROUTE_SCOPES: readonly ScopedRoute[] = [
  { method: 'GET', path: '/api/me', scope: null },
  { method: 'POST', path: '/mcp', scope: null },
  // 405 for every token (mcp/routes.ts), so an MCP client opens no event stream.
  { method: 'GET', path: '/mcp', scope: null },
  { method: 'DELETE', path: '/mcp', scope: null },

  { method: 'GET', path: '/api/library', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:docId', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:docId/versions', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:docId/live', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:docId/people', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:docId/page', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:docId/records', scope: 'documents:read' },
  { method: 'GET', path: '/api/widgets/:widgetId/image', scope: 'documents:read' },
  { method: 'GET', path: '/api/versions/:versionId/content', scope: 'documents:read' },
  { method: 'GET', path: '/api/versions/:versionId/threads', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:documentId/events', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:documentId/events/stream', scope: 'documents:read' },
  { method: 'GET', path: '/api/events/stream', scope: 'documents:read' },
  { method: 'GET', path: '/api/documents/:documentId/status', scope: 'documents:read' },

  { method: 'POST', path: '/api/upload', scope: 'documents:write' },
  { method: 'POST', path: '/api/documents/:docId/records', scope: 'documents:write' },
  { method: 'POST', path: '/api/documents/:docId/versions', scope: 'documents:write' },
  // Per field, in routes/documents.ts: title, description and narrowing to
  // private need documents:write; widening to org needs documents:publish.
  { method: 'PATCH', path: '/api/documents/:docId', scope: null },
  { method: 'PATCH', path: '/api/versions/:versionId', scope: 'documents:write' },

  { method: 'POST', path: '/api/versions/:versionId/threads', scope: 'comments:write' },
  { method: 'POST', path: '/api/threads/:threadId/comments', scope: 'comments:write' },
  { method: 'POST', path: '/api/threads/:threadId/resolve', scope: 'comments:write' },
  { method: 'POST', path: '/api/threads/:threadId/reopen', scope: 'comments:write' },
  { method: 'PATCH', path: '/api/comments/:commentId', scope: 'comments:write' },
  { method: 'DELETE', path: '/api/comments/:commentId', scope: 'comments:write' },
  { method: 'POST', path: '/api/comments/:commentId/restore', scope: 'comments:write' },

  { method: 'POST', path: '/api/documents/:documentId/events', scope: 'events:write' },
  { method: 'POST', path: '/api/documents/:documentId/status', scope: 'events:write' },

  { method: 'GET', path: '/api/documents/:docId/collaborators', scope: 'collaborators:manage' },
  { method: 'POST', path: '/api/documents/:docId/collaborators', scope: 'collaborators:manage' },
  { method: 'PATCH', path: '/api/documents/:docId/collaborators/:userId', scope: 'collaborators:manage' },
  { method: 'DELETE', path: '/api/documents/:docId/collaborators/:userId', scope: 'collaborators:manage' },

  { method: 'GET', path: '/api/users/lookup', scope: 'users:read' },
  { method: 'GET', path: '/api/users', scope: 'users:read' },
  { method: 'GET', path: '/api/users/mentionable', scope: 'users:read' },
  { method: 'GET', path: '/api/users/names', scope: 'users:read' },

  { method: 'DELETE', path: '/api/documents/:docId', scope: 'documents:delete' },
  { method: 'POST', path: '/api/documents/:docId/restore', scope: 'documents:delete' },

  { method: 'GET', path: '/api/documents/:docId/external-share', scope: 'documents:share_external' },
  { method: 'POST', path: '/api/documents/:docId/external-share', scope: 'documents:share_external' },
  { method: 'DELETE', path: '/api/documents/:docId/external-share', scope: 'documents:share_external' },
  { method: 'POST', path: '/api/documents/:docId/external-share/recipients', scope: 'documents:share_external' },
  { method: 'DELETE', path: '/api/documents/:docId/external-share/recipients/:recipientId', scope: 'documents:share_external' },
  { method: 'POST', path: '/api/documents/:docId/external-share/publish', scope: 'documents:share_external' },
  { method: 'POST', path: '/api/documents/:docId/external-share/freeze', scope: 'documents:share_external' },
  { method: 'GET', path: '/api/documents/:docId/external-share/views', scope: 'documents:share_external' },

  // A bearer sees and revokes only its own credential (the handlers check).
  { method: 'GET', path: '/api/authorizations', scope: null },
  { method: 'DELETE', path: '/api/authorizations/:kind/:id', scope: null },
  { method: 'DELETE', path: '/api/tokens/:id', scope: null },
];

/**
 * Routes no bearer may call, scoped or not: a credential that could call them
 * could mint itself a wider one, or they belong to the person's own browser.
 * Listed (with the reason) so the coverage test can tell "decided" from
 * "forgotten".
 */
export const SESSION_ONLY: readonly { method: Method; path: string; reason: string }[] = [
  { method: 'POST', path: '/api/documents/:docId/presence', reason: 'an open editor\'s heartbeat; agents are present through the live tools' },
  { method: 'POST', path: '/api/folders', reason: 'per-user library organisation' },
  { method: 'PATCH', path: '/api/folders/:folderId', reason: 'per-user library organisation' },
  { method: 'DELETE', path: '/api/folders/:folderId', reason: 'per-user library organisation' },
  { method: 'PUT', path: '/api/documents/:docId/folder', reason: 'per-user library organisation' },
  { method: 'GET', path: '/api/tokens', reason: 'credential management' },
  { method: 'POST', path: '/api/tokens', reason: 'credential management' },
  { method: 'PATCH', path: '/api/authorizations/:kind/:id', reason: 'credential management' },
  { method: 'GET', path: '/api/service-tokens', reason: 'credential management' },
  { method: 'POST', path: '/api/service-tokens', reason: 'credential management' },
  { method: 'DELETE', path: '/api/service-tokens/:id', reason: 'credential management' },
  { method: 'GET', path: '/oauth/device', reason: 'device approval' },
  { method: 'GET', path: '/api/device/pending', reason: 'device approval' },
  { method: 'POST', path: '/api/device/approve', reason: 'device approval' },
  { method: 'POST', path: '/api/device/deny', reason: 'device approval' },
  { method: 'GET', path: '/api/admin/stats', reason: 'admin' },
  { method: 'POST', path: '/auth/logout', reason: 'browser session' },
  { method: 'POST', path: '/hub/api/rollback/v1/:org/:docId', reason: 'browser version restore (session-only)' },
];

function compile(path: string): RegExp {
  const escaped = path
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${escaped}$`);
}

const COMPILED = ROUTE_SCOPES.map((r) => ({ ...r, re: compile(r.path) }));

/**
 * Looks up the scoped-route entry for a request. HEAD is matched as GET,
 * mirroring Hono's routing. Returns undefined for anything not in
 * ROUTE_SCOPES (including SESSION_ONLY routes).
 */
export function findScopedRoute(method: string, path: string): ScopedRoute | undefined {
  const m = method === 'HEAD' ? 'GET' : method;
  return COMPILED.find((r) => r.method === m && r.re.test(path));
}

/**
 * The fine scopes a stored credential holds. Migration 0015 converts every
 * row, but replicas still on the old code keep writing legacy values during a
 * deploy, so reads convert them the same way: a NULL key is a pre-cutover
 * unscoped key (LEGACY_FULL_ACCESS); an OAuth row holding no fine scope (e.g.
 * `["primer"]`) is a pre-grant consent (read + write + share). Unknown names
 * are dropped (fail closed).
 */
export function normalizeStoredScopes(raw: unknown, kind: 'api_key' | 'oauth'): ApiTokenScope[] {
  if (kind === 'api_key' && (raw === null || raw === undefined)) return [...LEGACY_FULL_ACCESS];
  const list = Array.isArray(raw) ? raw : [];
  const fine = list.filter(isApiTokenScope);
  if (kind === 'oauth' && fine.length === 0) return expandBundles(DEFAULT_CONSENT);
  return fine;
}

/**
 * Validates `scopes` from an untrusted request body. `undefined` (absent)
 * means an unrestricted token; otherwise it must be a non-empty array of
 * known scopes. Returns the deduplicated list in canonical order, or null
 * when invalid.
 */
export function parseRequestedScopes(
  raw: unknown,
): { ok: true; scopes: ApiTokenScope[] | null } | { ok: false } {
  if (raw === undefined) return { ok: true, scopes: null };
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false };
  if (!raw.every(isApiTokenScope)) return { ok: false };
  const set = new Set(raw);
  return { ok: true, scopes: [...set].sort() as ApiTokenScope[] };
}

/** The request's bearer scopes, or null for a browser session (or mock auth). */
export function tokenScopes(c: Context<{ Variables: AppVariables }>): readonly ApiTokenScope[] | null {
  return c.get('tokenScopes') ?? null;
}

const COMPILED_SESSION_ONLY = SESSION_ONLY.map((r) => ({ ...r, re: compile(r.path) }));

function isSessionOnly(method: string, path: string): boolean {
  const m = method === 'HEAD' ? 'GET' : method;
  return COMPILED_SESSION_ONLY.some((r) => r.method === m && r.re.test(path));
}

/** Whether the request may use `scope`: always for a session. */
export function hasScope(c: Context<{ Variables: AppVariables }>, scope: ApiTokenScope): boolean {
  const scopes = tokenScopes(c);
  return scopes === null || scopes.includes(scope);
}

/** 403 naming the consent bundle that holds the missing scope (RFC 6750 §3.1). */
export function insufficientScope(c: Context<{ Variables: AppVariables }>, scope: ApiTokenScope): Response {
  const bundle = bundleOf(scope);
  c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${bundle}"`);
  return c.json(
    { error: 'insufficient_scope', scope: bundle, message: `This authorization lacks the "${bundle}" scope.` },
    403,
  );
}

/**
 * Enforces bearer scopes. Requests without scopes (browser sessions, mock
 * auth, public paths) pass through untouched. A bearer gets 403
 * `session_required` on SESSION_ONLY routes, and may otherwise only call
 * routes in ROUTE_SCOPES whose scope it holds; everything else is 403
 * `insufficient_scope` — default deny. Handlers add argument checks
 * (hasScope / insufficientScope) where an argument needs more power.
 */
export const scopeMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const scopes = tokenScopes(c);
  if (scopes === null) return next();
  // The MCP transport gates each tool itself; GET/DELETE probes from MCP
  // clients must get the transport's own answer, not a scope error.
  if (c.req.path === '/mcp') return next();

  if (isSessionOnly(c.req.method, c.req.path)) {
    return c.json(
      { error: 'session_required', message: 'This operation requires a signed-in browser session.' },
      403,
    );
  }

  const route = findScopedRoute(c.req.method, c.req.path);
  if (route && (route.scope === null || scopes.includes(route.scope))) return next();
  if (route?.scope) return insufficientScope(c, route.scope);
  return c.json({ error: 'insufficient_scope', message: 'This authorization cannot call this endpoint.' }, 403);
};
