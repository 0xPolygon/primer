import type { MiddlewareHandler } from 'hono';

import type { AppVariables } from '../app.ts';

import { sanitizeLabel } from '../lib/actors.ts';

// `<id>; label="<label>"`. A quoted label admits no bare `"`, so two header
// values (joined with ", " by fetch) never match.
const AGENT_HEADER_RE = /^([A-Za-z0-9._:-]{1,64});\s*label="((?:[^"\\]|\\.)*)"$/;

/**
 * Parses `Primer-Agent: <id>; label="<label>"` on bearer requests and records
 * the agent on `user.via.agent`: display and attribution only, never read for
 * authorization. Refused on sessions and OAuth endpoints, where no
 * authorization would carry it.
 */
export const agentHeaderMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const raw = c.req.header('primer-agent');
  if (raw === undefined) return next();

  const user = c.get('user');
  // Header bytes arrive as latin1; clients send the label as UTF-8.
  const match = AGENT_HEADER_RE.exec(Buffer.from(raw, 'latin1').toString('utf8').trim());
  const label = match ? sanitizeLabel(match[2].replace(/\\(.)/g, '$1')) : '';
  if (!user || c.get('authMethod') !== 'bearer' || c.req.path.startsWith('/oauth/') || !match || label === '') {
    return c.json(
      {
        error: 'invalid_agent_header',
        message: 'Primer-Agent is one `<id>; label="<label>"` value, sent only with a Primer bearer token.',
      },
      400,
    );
  }

  c.set('user', { ...user, via: { ...user.via, agent: { id: match[1], label } } });
  return next();
};
