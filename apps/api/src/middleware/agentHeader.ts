import type { MiddlewareHandler } from 'hono';
import type { AppVariables } from '../app.ts';

/**
 * Parses `Primer-Agent: <id>; label="<label>"` on bearer requests and records
 * the agent on `user.via.agent` (display and attribution only).
 * Stub: lane R fills it (plan Task 2).
 */
export const agentHeaderMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (_c, next) => next();
