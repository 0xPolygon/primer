import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { db } from '../../db/client.ts';
import { oauthClients } from '../../db/schema.ts';
import { sanitizeLabel } from '../../lib/actors.ts';
import { generateClientId } from './tokens.ts';

/**
 * The fixed callback allow-list: registration accepts these exact URIs, plus
 * a loopback http one on any port (RFC 8252). Add a client here to onboard it.
 */
export const REDIRECT_URI_ALLOWLIST: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
] as const;

/** The one known client: claude.ai's connector, identified by its callback. */
const VERIFIED_CALLBACKS: Readonly<Record<string, string>> = {
  'https://claude.ai/api/mcp/auth_callback': 'Claude',
};

/** The stdio MCP server's fixed public client (migration 0015 seeds it). */
export const MCP_CLI_CLIENT_ID = 'primer-mcp';

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(?=[/?]|$)/;

/**
 * A hosted agent platform, from deployment config: every instance it runs
 * lives at `<label>.<domain>` and signs in on the one callback path there.
 * All three variables unset turns this off; some set is a config error.
 */
export interface HostedPlatform {
  domain: string;
  name: string;
  callbackPath: string;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function hostedPlatform(env: NodeJS.ProcessEnv = process.env): HostedPlatform | null {
  const domain = (env.OAUTH_PLATFORM_DOMAIN ?? '').trim().toLowerCase();
  const name = sanitizeLabel(env.OAUTH_PLATFORM_NAME ?? '');
  const callbackPath = (env.OAUTH_PLATFORM_CALLBACK_PATH ?? '').trim();
  if (!domain && !name && !callbackPath) return null;
  if (!domain.split('.').every((l) => DNS_LABEL.test(l)) || !domain.includes('.')) {
    throw new Error('OAUTH_PLATFORM_DOMAIN must be a domain such as agents.example.com');
  }
  if (!name) throw new Error('OAUTH_PLATFORM_NAME must be set with OAUTH_PLATFORM_DOMAIN');
  if (!/^(?:\/[A-Za-z0-9_-]+)+$/.test(callbackPath)) {
    throw new Error('OAUTH_PLATFORM_CALLBACK_PATH must be a path such as /primer/callback');
  }
  return { domain, name, callbackPath };
}

/**
 * An instance callback of the hosted platform: exactly
 * `https://<label>.<domain><callback path>`, one DNS label deep, matched on
 * the raw string (the host case-insensitively) so no port, userinfo, query
 * or fragment gets through.
 */
export function isPlatformCallback(uri: string, platform = hostedPlatform()): boolean {
  if (!platform || !uri.startsWith('https://')) return false;
  const rest = uri.slice('https://'.length);
  const slash = rest.indexOf('/');
  if (slash < 0 || rest.slice(slash) !== platform.callbackPath) return false;
  const host = rest.slice(0, slash).toLowerCase();
  const suffix = `.${platform.domain}`;
  return host.endsWith(suffix) && DNS_LABEL.test(host.slice(0, -suffix.length));
}

/** A callback that returns to a program on the person's own computer. */
export function isLoopback(uri: string): boolean {
  const u = URL.parse(uri);
  return u?.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
}

/** A loopback URI without its port: RFC 8252 lets a native app pick any port. */
const withoutLoopbackPort = (uri: string) => uri.replace(LOOPBACK, 'http://$1');

/** An allow-listed callback, a hosted platform's, or a loopback one; never a fragment or userinfo. */
export function isRedirectUriAllowed(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  const authority = uri.split('//')[1]?.split(/[/?]/)[0] ?? '';
  if (uri.includes('#') || authority.includes('@') || parsed.username || parsed.password) return false;
  return REDIRECT_URI_ALLOWLIST.includes(uri) || LOOPBACK.test(uri) || isPlatformCallback(uri);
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
 * request's callback is a known one (claude.ai's, or a hosted platform
 * instance's) and the client registered nothing else, so a grant made there
 * was approved for that callback alone.
 */
export function verifiedName(client: Pick<OAuthClientRow, 'redirectUris'>, redirectUri: string): string | null {
  if (client.redirectUris.length !== 1 || client.redirectUris[0] !== redirectUri) return null;
  const platform = hostedPlatform();
  return VERIFIED_CALLBACKS[redirectUri] ?? (platform && isPlatformCallback(redirectUri, platform) ? platform.name : null);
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
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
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
