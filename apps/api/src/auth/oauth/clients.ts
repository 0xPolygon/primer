import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db } from '../../db/client.ts';
import { oauthClients } from '../../db/schema.ts';
import { generateClientId } from './tokens.ts';

/** The one known client: claude.ai's connector, identified by its callback. */
const VERIFIED_CALLBACKS: Readonly<Record<string, string>> = {
  'https://claude.ai/api/mcp/auth_callback': 'Claude',
};

/** The stdio MCP server's fixed public client (migration 0015 seeds it). */
export const MCP_CLI_CLIENT_ID = 'primer-mcp';

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?(?=[/?]|$)/;

/** A loopback URI without its port: RFC 8252 lets a native app pick any port. */
const withoutLoopbackPort = (uri: string) => uri.replace(LOOPBACK, 'http://$1');

/**
 * Open registration (RFC 7591) accepts any https callback, or a loopback
 * http one on any port (RFC 8252). No fragment and no userinfo.
 */
export function isRedirectUriAllowed(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  const authority = uri.split('//')[1]?.split(/[/?]/)[0] ?? '';
  if (uri.includes('#') || authority.includes('@') || parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return parsed.hostname !== '';
  return parsed.protocol === 'http:' && LOOPBACK.test(uri);
}

/** Exact match against a registered URI; for loopback, any port. */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  if (!LOOPBACK.test(requested) || !URL.canParse(requested)) return false;
  const bare = withoutLoopbackPort(requested);
  return registered.some((r) => LOOPBACK.test(r) && withoutLoopbackPort(r) === bare);
}

/**
 * The known name of a verified client, else null. Verified means the
 * request's callback is a known one and the client registered nothing else,
 * so a grant made there was approved for that callback alone.
 */
export function verifiedName(client: Pick<OAuthClientRow, 'redirectUris'>, redirectUri: string): string | null {
  const name = VERIFIED_CALLBACKS[redirectUri];
  return name && client.redirectUris.length === 1 && client.redirectUris[0] === redirectUri ? name : null;
}

export interface OAuthClientRow {
  id: string;
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  createdAt: Date | string;
}

export async function getClient(clientId: string): Promise<OAuthClientRow | null> {
  const rows = (await db.execute(sql`
    SELECT id, client_id AS "clientId", client_name AS "clientName",
           redirect_uris AS "redirectUris", grant_types AS "grantTypes",
           token_endpoint_auth_method AS "tokenEndpointAuthMethod",
           created_at AS "createdAt"
    FROM oauth_clients WHERE client_id = ${clientId} LIMIT 1
  `)) as unknown as OAuthClientRow[];
  return rows[0] ?? null;
}

export interface CreateClientInput {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
}

export async function createClient(input: CreateClientInput): Promise<OAuthClientRow> {
  const id = uuidv7();
  const clientId = generateClientId();
  await db.insert(oauthClients).values({
    id,
    clientId,
    clientName: input.clientName,
    redirectUris: input.redirectUris,
    grantTypes: input.grantTypes,
    tokenEndpointAuthMethod: 'none',
  });
  const row = await getClient(clientId);
  if (!row) throw new Error('createClient failed to read back inserted row');
  return row;
}
