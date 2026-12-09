import type { ResourcePath } from './grants.ts';

/**
 * The audience an RFC 8707 `resource` names: Primer itself ('/') or its MCP
 * endpoint ('/mcp'); absent means '/mcp' (the claude.ai connector's). Null
 * for anything else (answer invalid_target). Either path is one Primer
 * audience: its tokens work on REST and on /mcp.
 */
export function resourcePath(issuer: string, raw: string | null | undefined): ResourcePath | null {
  if (raw === null || raw === undefined || raw === '') return '/mcp';
  if (raw === issuer || raw === `${issuer}/`) return '/';
  if (raw === `${issuer}/mcp`) return '/mcp';
  return null;
}
