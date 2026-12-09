import './env.ts';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { parseAdminEmails } from './auth/admin.ts';
import { logger } from './logger.ts';
import { storageFromEnv } from './storage/fromEnv.ts';
import { notifierFromEnv } from './notifications/fromEnv.ts';
import { startPurgeInterval } from './jobs/purge.ts';
import { startEventWakePoller } from './lib/events.ts';
import { startLiveIndexInterval } from './jobs/liveIndex.ts';
import { mockResolver, makeOktaResolver, type UserResolver } from './auth/resolver.ts';
import { OpenIdClientAdapter, makeDisabledOktaAdapter, type OidcAdapter } from './auth/okta.ts';
import { makeBearerResolver, composeResolvers } from './auth/bearer.ts';
import { makeOAuthBearerResolver } from './auth/oauth/bearer.ts';
import { startAccessListener } from './auth/revocation.ts';

const port = Number(process.env.PORT ?? 3000);
const { storage, description: storageDescription } = storageFromEnv();
const notifier = notifierFromEnv();

const rawAuthMode = process.env.AUTH_MODE;
if (rawAuthMode?.toLowerCase() === 'proxy') {
  throw new Error(
    'AUTH_MODE=proxy was removed; sign-in is OIDC (AUTH_MODE=okta, OKTA_ISSUER may be any OIDC issuer). See docs/self-host.md.',
  );
}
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

const sessionCookieName = process.env.SESSION_COOKIE_NAME ?? 'primer_sid';

let userResolver: UserResolver;
let oktaAdapter: OidcAdapter;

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
  userResolver = makeOktaResolver({ cookieName: sessionCookieName });
  oktaAdapter = new OpenIdClientAdapter({
    issuer,
    clientId,
    clientSecret,
    redirectUri: `${authBaseUrl.replace(/\/$/, '')}/auth/callback`,
    scope: 'openid profile email',
  });
} else {
  userResolver = mockResolver;
  oktaAdapter = makeDisabledOktaAdapter();
}

// OAuth bearer runs first (primer_oat_ tokens), then PAT bearer (primer_pat_),
// then the session/mock resolver as fallback.
userResolver = composeResolvers(makeOAuthBearerResolver(), makeBearerResolver(), userResolver);

// Count only — never log the emails themselves. Zero admins means the
// service-token endpoints are unreachable (fail closed).
const adminEmails = parseAdminEmails(process.env.ADMIN_EMAILS);
logger.info({ adminCount: adminEmails.length }, 'admin allowlist loaded');

const app = createApp({
  storage,
  notifier,
  userResolver,
  oktaAdapter,
  authCookieName: sessionCookieName,
  authBaseUrl: process.env.AUTH_BASE_URL,
  adminEmails,
});

const purgeIntervalMs = process.env.PURGE_INTERVAL_MS
  ? Number(process.env.PURGE_INTERVAL_MS)
  : undefined;
const stopPurge = startPurgeInterval({ storage, intervalMs: purgeIntervalMs });
// Streams on this replica wake for events committed by any replica.
const stopEventWakes = startEventWakePoller();
// Live documents' text reaches search after people edit them in the browser.
const stopLiveIndex = startLiveIndexInterval();
const stopAccessListener = startAccessListener();

const server = serve({ fetch: app.fetch, port }, () => {
  logger.info({ port, storage: storageDescription, authMode }, 'primer api listening');
});

const shutdown = async () => {
  await Promise.all([stopPurge(), stopLiveIndex()]);
  // Open streams keep cross-replica wakes and revocations until they close.
  const stopListeners = () => {
    stopEventWakes();
    stopAccessListener();
  };
  if ('close' in server) {
    const http = server as {
      close: (cb?: () => void) => void;
      closeIdleConnections?: () => void;
      closeAllConnections?: () => void;
    };
    http.close(() => {
      stopListeners();
      process.exit(0);
    });
    http.closeIdleConnections?.();
    // In-flight requests get a few seconds to finish; open event streams would
    // otherwise hold the exit, so they are cut then (browsers reconnect).
    setTimeout(() => http.closeAllConnections?.(), 5_000).unref();
  } else {
    stopListeners();
    process.exit(0);
  }
};
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
