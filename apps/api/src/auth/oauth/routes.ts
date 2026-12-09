import type { Hono } from 'hono';
import { registerOAuthMetadataRoutes } from './metadata.ts';
import { registerOAuthRegistrationRoute } from './register.ts';
import { registerOAuthAuthorizationRoutes } from './authorize.ts';
import { registerOAuthTokenRoute } from './token.ts';
import { registerOAuthRevocationRoute } from './revoke.ts';
import { handleDeviceCodeToken, registerOAuthDeviceRoutes } from './device.ts';
import { oauthRateLimitMiddleware } from './rateLimit.ts';

export interface OAuthRoutesDeps {
  issuer: string;
  sessionCookieName: string;
}

export function registerOAuthRoutes(app: Hono<any>, deps: OAuthRoutesDeps): void {
  // Rate limits — mounted per-endpoint so bucket keys stay scoped.
  app.use('/oauth/register', oauthRateLimitMiddleware({ capacity: 5, refillPerSecond: 1 / 60 }));
  app.use('/oauth/authorize', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/consent', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/token', oauthRateLimitMiddleware({ capacity: 30, refillPerSecond: 1 / 2 }));
  app.use('/oauth/device_authorization', oauthRateLimitMiddleware({ capacity: 10, refillPerSecond: 1 / 6 }));
  app.use('/oauth/device/code', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/device/consent', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));
  app.use('/oauth/revoke', oauthRateLimitMiddleware({ capacity: 20, refillPerSecond: 1 / 3 }));

  registerOAuthMetadataRoutes(app, { issuer: deps.issuer });
  registerOAuthRegistrationRoute(app);
  registerOAuthAuthorizationRoutes(app, { issuer: deps.issuer, sessionCookieName: deps.sessionCookieName });
  registerOAuthTokenRoute(app, { issuer: deps.issuer, deviceCode: handleDeviceCodeToken });
  registerOAuthRevocationRoute(app);
  registerOAuthDeviceRoutes(app, { issuer: deps.issuer, sessionCookieName: deps.sessionCookieName });
}
