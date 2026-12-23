import './env.ts';
import type { Database } from '@primer/db';

import { serve } from '@hono/node-server';
import { createDatabase } from '@primer/db';

import type {OktaAdapter} from './auth/okta.ts';
import type {UserResolver} from './auth/resolver.ts';
import type { Notifier } from './notifications/notifier.ts';

import { createApp } from './app.ts';
import { parseAdminEmails } from './auth/admin.ts';
import { makeBearerResolver, composeResolvers } from './auth/bearer.ts';
import { makeOAuthBearerResolver } from './auth/oauth/bearer.ts';
import { OpenIdClientAdapter, makeDisabledOktaAdapter  } from './auth/okta.ts';
import { mockResolver, makeOktaResolver  } from './auth/resolver.ts';
import { buildOktaScope, parseServiceAccountClaimSetting } from './auth/serviceAccountClaim.ts';
import { startPurgeInterval } from './jobs/purge.ts';
import { publishDocEvents, rowToDTO } from './lib/events.ts';
import { logger } from './logger.ts';
import { MailgunNotifier } from './notifications/mailgun.ts';
import { NoopNotifier } from './notifications/notifier.ts';
import { storageFromEnv } from './storage/fromEnv.ts';

const port = Number(process.env.PORT ?? 3000);
const { storage, description: storageDescription } = storageFromEnv();
function deriveDomain(fromAddress: string): string | undefined {
  // Accepts "primer@domain" or "Primer <primer@domain>" — returns the host part.
  const match = fromAddress.match(/<?[^<\s@]+@([^>\s]+)>?\s*$/);
  return match?.[1];
}

function buildNotifier(database: Database): Notifier {
  const apiKey = process.env.MAILGUN_API_KEY;
  const fromAddress = process.env.EMAIL_FROM;
  const appBaseUrl = process.env.AUTH_BASE_URL;
  const domain = process.env.MAILGUN_DOMAIN ?? (fromAddress ? deriveDomain(fromAddress) : undefined);
  const apiBaseUrl = process.env.MAILGUN_API_BASE_URL;
  if (apiKey && fromAddress && appBaseUrl && domain) {
    logger.info({ fromAddress, domain, apiBaseUrl }, 'notifier: Mailgun enabled');
    return new MailgunNotifier({ apiKey, domain, fromAddress, appBaseUrl, apiBaseUrl, db: database });
  }
  logger.warn(
    {
      hasApiKey: !!apiKey,
      hasFromAddress: !!fromAddress,
      hasAppBaseUrl: !!appBaseUrl,
      hasDomain: !!domain,
    },
    'notifier: Mailgun env incomplete, falling back to NoopNotifier',
  );
  return new NoopNotifier();
}
const rawAuthMode = process.env.AUTH_MODE;
if (!rawAuthMode || !['mock', 'okta'].includes(rawAuthMode.toLowerCase())) {
  throw new Error(
    "AUTH_MODE must be explicitly set to 'mock' or 'okta'. " +
      "Refusing to start with an implicit default. " +
      'For local dev, set AUTH_MODE=mock in your .env file.',
  );
}
const authMode = rawAuthMode.toLowerCase();

if (authMode === 'mock' && process.env.NODE_ENV === 'production') {
  throw new Error(
    'AUTH_MODE=mock is not permitted when NODE_ENV=production. ' +
      'Set AUTH_MODE=okta and provide OKTA_ISSUER, OKTA_CLIENT_ID, OKTA_CLIENT_SECRET, AUTH_BASE_URL.',
  );
}
if (authMode === 'mock') {
  logger.warn(
    'AUTH_MODE=mock — every request is authenticated as a mock persona (default mock-user-1; pick per browser at /auth/mock). Do not deploy this to any shared environment.',
  );
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required');
}
const db = createDatabase({
  url: databaseUrl,
  onCommittedEvents: (documentId, rows) => publishDocEvents(documentId, rows.map(rowToDTO)),
});
const notifier = buildNotifier(db);

const sessionCookieName = process.env.SESSION_COOKIE_NAME ?? 'primer_sid';

// Parsed in every auth mode, so a typo fails on a developer's machine before it reaches
// a deployment. Inert under AUTH_MODE=mock, where nobody signs in through the identity provider.
const serviceAccountClaim = parseServiceAccountClaimSetting(process.env);
const oktaScope = buildOktaScope(process.env.OKTA_EXTRA_SCOPES);

let userResolver: UserResolver;
let oktaAdapter: OktaAdapter;

if (authMode === 'okta') {
  const issuer = process.env.OKTA_ISSUER;
  const clientId = process.env.OKTA_CLIENT_ID;
  const clientSecret = process.env.OKTA_CLIENT_SECRET;
  const authBaseUrl = process.env.AUTH_BASE_URL;
  if (!issuer || !clientId || !clientSecret || !authBaseUrl) {
    throw new Error(
      'AUTH_MODE=okta but one of OKTA_ISSUER, OKTA_CLIENT_ID, OKTA_CLIENT_SECRET, AUTH_BASE_URL is missing.'
    );
  }
  userResolver = makeOktaResolver({ cookieName: sessionCookieName, db });
  oktaAdapter = new OpenIdClientAdapter({
    issuer,
    clientId,
    clientSecret,
    redirectUri: `${authBaseUrl.replace(/\/$/, '')}/auth/callback`,
    scope: oktaScope,
    ...(serviceAccountClaim ? { serviceAccountClaimName: serviceAccountClaim.claim } : {}),
  });
} else {
  userResolver = mockResolver;
  oktaAdapter = makeDisabledOktaAdapter();
}

// OAuth bearer runs first (primer_oat_ tokens), then PAT bearer (primer_pat_),
// then the session/mock resolver as fallback.
userResolver = composeResolvers(makeOAuthBearerResolver({ db }), makeBearerResolver({ db }), userResolver);

// Count only — never log the emails themselves. Zero admins means the
// service-token endpoints are unreachable (fail closed).
const adminEmails = parseAdminEmails(process.env.ADMIN_EMAILS);
logger.info({ adminCount: adminEmails.length }, 'admin allowlist loaded');

const app = createApp({
  db,
  storage,
  notifier,
  userResolver,
  oktaAdapter,
  authCookieName: sessionCookieName,
  authBaseUrl: process.env.AUTH_BASE_URL,
  serviceAccountClaim,
  adminEmails,
});

const purgeIntervalMs = process.env.PURGE_INTERVAL_MS
  ? Number(process.env.PURGE_INTERVAL_MS)
  : undefined;
const stopPurge = startPurgeInterval({ storage, db, intervalMs: purgeIntervalMs });

const server = serve({ fetch: app.fetch, port }, () => {
  logger.info({ port, storage: storageDescription, authMode }, 'primer api listening');
});

const shutdown = async () => {
  await stopPurge();
  if ('close' in server) {
    (server as { close: (cb?: () => void) => void }).close(() => process.exit(0));
  } else {
    process.exit(0);
  }
};
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
