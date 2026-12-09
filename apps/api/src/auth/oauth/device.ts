import type { Context, Hono } from 'hono';
import { err } from './token.ts';

export interface DeviceRoutesOptions {
  issuer: string;
  sessionCookieName: string;
}

/**
 * RFC 8628 device authorization grant: POST /oauth/device_authorization,
 * GET /oauth/device (approval page, session only), POST /oauth/device/consent.
 * The token side is the device-code branch of /oauth/token.
 * Stub: lane O fills the handlers (plan Task 6); the routes are final.
 */
export function registerOAuthDeviceRoutes(app: Hono, _opts: DeviceRoutesOptions): void {
  const notImplemented = () => new Response(JSON.stringify({ error: 'not_implemented' }), {
    status: 501,
    headers: { 'content-type': 'application/json' },
  });
  app.post('/oauth/device_authorization', notImplemented);
  app.get('/oauth/device', notImplemented);
  app.post('/oauth/device/consent', notImplemented);
}

/** The device-code branch of /oauth/token. */
export async function handleDeviceCodeToken(c: Context, _body: URLSearchParams): Promise<Response> {
  return err(c, 'unsupported_grant_type', 'device_code');
}
