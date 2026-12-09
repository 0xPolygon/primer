import type { Hono } from 'hono';
import type { AppVariables } from '../app.ts';

/**
 * API keys and OAuth grants, listed together (GET), renamed (PATCH, session
 * only) and revoked (DELETE; a bearer may revoke only itself).
 * Stub: lane S fills the handlers (plan Task 8); the routes are final.
 */
export function registerAuthorizationRoutes(app: Hono<{ Variables: AppVariables }>): void {
  const notImplemented = () => new Response(JSON.stringify({ error: 'not_implemented' }), {
    status: 501,
    headers: { 'content-type': 'application/json' },
  });
  app.get('/api/authorizations', notImplemented);
  app.patch('/api/authorizations/:kind/:id', notImplemented);
  app.delete('/api/authorizations/:kind/:id', notImplemented);
}
