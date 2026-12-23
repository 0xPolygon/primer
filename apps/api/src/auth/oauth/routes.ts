import type { Database } from '@primer/db';
import type { Env, Hono } from 'hono';

import { registerOAuthAuthorizationRoutes } from './authorize.ts';
import { registerOAuthMetadataRoutes } from './metadata.ts';
import { oauthRateLimitMiddleware } from './rateLimit.ts';
import { registerOAuthRegistrationRoute } from './register.ts';
import { registerOAuthRevocationRoute } from './revoke.ts';
import { registerOAuthTokenRoute } from './token.ts';

export interface OAuthRoutesDeps {
  issuer: string;
  sessionCookieName: string;
  db: Database;
}

export function registerOAuthRoutes<E extends Env>(app: Hono<E>, deps: OAuthRoutesDeps): void {
  // Rate limits — mounted per-endpoint so bucket keys stay scoped.
  app.use('/oauth/register', oauthRateLimitMiddleware({ capacity: 5, refillPerSecond: 1 / 60 }));
  app.use('/oauth/authorize', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/consent', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/consent/confirm', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/token', oauthRateLimitMiddleware({ capacity: 30, refillPerSecond: 1 / 2 }));
  app.use('/oauth/revoke', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));

  registerOAuthMetadataRoutes(app, { issuer: deps.issuer });
  registerOAuthRegistrationRoute(app, { db: deps.db });
  registerOAuthAuthorizationRoutes(app, { issuer: deps.issuer, sessionCookieName: deps.sessionCookieName, db: deps.db });
  registerOAuthTokenRoute(app, { issuer: deps.issuer, db: deps.db });
  registerOAuthRevocationRoute(app, { db: deps.db });
}
