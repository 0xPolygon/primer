import type { MiddlewareHandler } from 'hono';

import { PrimerAgentHeader } from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';
import type { Refusal } from '../lib/validate.ts';

import { sanitizeLabel } from '../lib/actors.ts';
import { validate } from '../lib/validate.ts';

const INVALID_AGENT_HEADER: Refusal = {
  status: 400,
  body: {
    error: 'invalid_agent_header',
    message: 'Primer-Agent is one `<id>; label="<label>"` value, sent only with a Primer bearer token.',
  },
};

/**
 * Parses `Primer-Agent: <id>; label="<label>"` on bearer requests and records
 * the agent on `user.via.agent`: display and attribution only, never read for
 * authorization. Refused on sessions and OAuth endpoints, where no
 * authorization would carry it.
 */
export const agentHeaderMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const raw = c.req.header('primer-agent');
  if (raw === undefined) return next();

  // Header bytes arrive as latin1; clients send the label as UTF-8.
  const agent = await validate(c, {
    schema: PrimerAgentHeader,
    value: Buffer.from(raw, 'latin1').toString('utf8'),
    refusal: INVALID_AGENT_HEADER,
  });
  if (!agent.ok) return agent.response;

  const user = c.get('user');
  const label = sanitizeLabel(agent.data.label);
  if (!user || c.get('authMethod') !== 'bearer' || c.req.path.startsWith('/oauth/') || label === '') {
    return c.json(INVALID_AGENT_HEADER.body, INVALID_AGENT_HEADER.status);
  }

  c.set('user', { ...user, via: { ...user.via, agent: { id: agent.data.id, label } } });
  return next();
};
