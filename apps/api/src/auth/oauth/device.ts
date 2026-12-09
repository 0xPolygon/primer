import type { Context, Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { ConsentScope } from '@polygonlabs/primer-api-types';
import { CONSENT_SCOPES, expandBundles } from '@polygonlabs/primer-api-types';
import { db } from '../../db/client.ts';
import { sanitizeLabel } from '../../lib/actors.ts';
import { extractRequesterIp } from '../../lib/requesterIp.ts';
import { checkRateLimit } from '../../lib/rateLimiter.ts';
import { generateDeviceCode, generateUserCode, hashToken } from '../tokens.ts';
import { getClient } from './clients.ts';
import { createGrant, type ResourcePath } from './grants.ts';
import { resourcePath } from './resource.ts';
import {
  approvedBundles,
  approvedLabel,
  consentSession,
  consumeConsentRequest,
  createConsentRequest,
  errorPage,
  esc,
  htmlPage,
  renderConsent,
  requestedBundles,
} from './consentPage.ts';
import { DEVICE_CODE_GRANT, err, issueTokens, lockGrant, sameAudience, scopesWithin } from './token.ts';

const DEVICE_TTL_SECONDS = 600;
const INTERVAL_SECONDS = 5;
const SLOW_DOWN_SECONDS = 5;
/** Wrong or right, at most this many user-code lookups per person a minute. */
const USER_CODE_ATTEMPTS_PER_MINUTE = 5;

export interface DeviceRoutesOptions {
  issuer: string;
  sessionCookieName: string;
}

interface DeviceRow {
  id: string;
  userCode: string;
  status: string;
  userId: string | null;
  clientId: string;
  clientLabel: string | null;
  requesterIp: string | null;
  requestedScopes: string[] | null;
  resourcePath: string | null;
  grantId: string | null;
  intervalSeconds: number;
  lastPolledAt: Date | string | null;
  expiresAt: Date | string;
}

// Only rows from this flow (client_id set): /api/device rows are a separate
// flow that mints keys, and must never be redeemed or approved here.
const SELECT_DEVICE = sql`
  SELECT id, user_code AS "userCode", status, user_id AS "userId", client_id AS "clientId",
         client_label AS "clientLabel", requester_ip AS "requesterIp", requested_scopes AS "requestedScopes",
         resource_path AS "resourcePath", grant_id AS "grantId", interval_seconds AS "intervalSeconds",
         last_polled_at AS "lastPolledAt", expires_at AS "expiresAt"
  FROM device_authorizations
`;

/** "wdjb mzht", "WDJBMZHT" and "WDJB-MZHT" are the same code. */
function normalizeUserCode(raw: string): string {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

const asPath = (p: string | null): ResourcePath => (p === '/' ? '/' : '/mcp');

export const DEVICE_CODE_WARNING =
  'Only enter a code you started yourself on your own device. Never enter a code someone sent you: it gives them access to your documents as you.';

/** The code is typed here by hand and posted; a code in a link is never read. */
function codeEntryPage(c: Context, message?: string, status = 200) {
  return htmlPage(
    c,
    'Connect a device to Primer',
    `<h1>Connect a device to Primer</h1>
<p class="warn"><strong>${esc(DEVICE_CODE_WARNING)}</strong></p>
${message ? `<p class="note">${esc(message)}</p>` : ''}
<form method="POST" action="/oauth/device/code">
<label>Enter the code shown on your device <input type="text" name="user_code" autocomplete="off" autofocus></label>
<button class="primary" type="submit">Continue</button>
</form>`,
    status,
  );
}

/**
 * RFC 8628 device authorization grant: POST /oauth/device_authorization,
 * GET /oauth/device (code entry, session only), POST /oauth/device/code (the
 * consent page), POST /oauth/device/consent. The token side is
 * handleDeviceCodeToken.
 */
export function registerOAuthDeviceRoutes(app: Hono, opts: DeviceRoutesOptions): void {
  app.post('/oauth/device_authorization', async (c) => {
    const body = new URLSearchParams(await c.req.text());
    const client = await getClient(body.get('client_id') ?? '');
    if (!client) return err(c, 'invalid_client', 'unknown client_id', 401);
    if (!client.grantTypes.includes(DEVICE_CODE_GRANT)) {
      return err(c, 'unauthorized_client', 'client is not registered for the device grant');
    }
    const requested = requestedBundles(body.get('scope'));
    if (!requested) return err(c, 'invalid_scope', 'unknown scope');
    const path = resourcePath(opts.issuer, body.get('resource'));
    if (!path) return err(c, 'invalid_target', 'resource is not this Primer');
    const clientLabel = sanitizeLabel(body.get('client_label') ?? '') || null;
    const requesterIp = extractRequesterIp(c);

    const { deviceCode, deviceCodeHash } = generateDeviceCode();
    const userCode = generateUserCode();
    await db.execute(sql`
      INSERT INTO device_authorizations
        (id, device_code_hash, user_code, status, client_id, client_label, requester_ip, requested_scopes,
         resource_path, interval_seconds, expires_at)
      VALUES (${uuidv7()}, ${deviceCodeHash}, ${userCode}, 'pending', ${client.clientId}, ${clientLabel}, ${requesterIp},
              ${sql.raw(`ARRAY[${requested.map((b) => `'${b}'`).join(',')}]::text[]`)}, ${path},
              ${INTERVAL_SECONDS}, now() + make_interval(secs => ${DEVICE_TTL_SECONDS}))
    `);
    // No verification_uri_complete (optional in RFC 8628): a link carrying the
    // code is what device-code phishing sends. The person types the code.
    return c.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${opts.issuer}/oauth/device`,
      expires_in: DEVICE_TTL_SECONDS,
      interval: INTERVAL_SECONDS,
    });
  });

  app.get('/oauth/device', async (c) => {
    const session = await consentSession(c, opts.sessionCookieName);
    if (!session) return c.redirect(`/auth/login?return_to=${encodeURIComponent('/oauth/device')}`, 302);
    return codeEntryPage(c);
  });

  // Public path (a plain form post carries no CSRF header); the session is
  // checked here, and a cross-site post carries no session cookie (SameSite=Lax).
  app.post('/oauth/device/code', async (c) => {
    const session = await consentSession(c, opts.sessionCookieName);
    if (!session) return c.redirect(`/auth/login?return_to=${encodeURIComponent('/oauth/device')}`, 302);
    const raw = new URLSearchParams(await c.req.text()).get('user_code');
    if (!raw) return codeEntryPage(c, 'Enter the code shown on your device.', 400);
    // Counted before the lookup, the same for a right or wrong code.
    if (!checkRateLimit(`device-code:${session.user.id}`, USER_CODE_ATTEMPTS_PER_MINUTE)) {
      return codeEntryPage(c, 'Too many attempts. Wait a few minutes and try again.', 429);
    }
    const rows = (await db.execute(sql`
      ${SELECT_DEVICE}
      WHERE user_code = ${normalizeUserCode(raw)} AND client_id IS NOT NULL
        AND status = 'pending' AND expires_at > now()
      LIMIT 1
    `)) as unknown as DeviceRow[];
    const row = rows[0];
    const client = row ? await getClient(row.clientId) : null;
    if (!row || !client) return codeEntryPage(c, 'That code is unknown or has expired. Check your device.', 404);

    const csrf = await createConsentRequest({
      sid: session.sid,
      userId: session.user.id,
      clientId: row.clientId,
      resourcePath: asPath(row.resourcePath),
      deviceAuthorizationId: row.id,
      expiresAt: new Date(row.expiresAt),
    });
    return renderConsent(c, {
      action: '/oauth/device/consent',
      clientName: client.clientName,
      account: session.user,
      csrf,
      unverifiedLabel: true,
      clientLabel: row.clientLabel,
      userCode: row.userCode,
      requesterIp: row.requesterIp ?? 'unknown',
    });
  });

  app.post('/oauth/device/consent', async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const session = await consentSession(c, opts.sessionCookieName);
    if (!session) return errorPage(c, 'not_authenticated', 'sign in to Primer in this browser first');
    const req = await consumeConsentRequest(form.get('csrf') ?? '', session.sid, 'device');
    if (!req) return errorPage(c, 'invalid_request', 'this approval form has expired or was already used; enter the code again');

    if (form.get('decision') !== 'allow') {
      await db.execute(sql`
        UPDATE device_authorizations SET status = 'denied'
        WHERE id = ${req.deviceAuthorizationId} AND status = 'pending'
      `);
      return htmlPage(c, 'Denied', '<h1>Denied</h1><p>The device was not connected. You can close this page.</p>');
    }
    if (form.get('started_here') !== 'on') {
      return errorPage(c, 'invalid_request', 'confirm that you started this sign-in yourself, or deny');
    }
    const bundles = approvedBundles(form, req.requested);
    if (!bundles) return errorPage(c, 'invalid_scope', 'a scope was approved that this page did not offer');
    if (bundles.length === 0) return errorPage(c, 'invalid_scope', 'approve at least one kind of access, or deny');
    const client = await getClient(req.clientId);
    if (!client) return errorPage(c, 'invalid_client', 'Unknown client_id');
    // A stale second tab must not replace the grant another tab just approved.
    const stillPending = (await db.execute(sql`
      SELECT 1 FROM device_authorizations WHERE id = ${req.deviceAuthorizationId} AND status = 'pending' AND expires_at > now()
    `)) as unknown as unknown[];
    if (stillPending.length === 0) return errorPage(c, 'expired_token', 'the device code expired or was already used');

    const grant = await createGrant({
      userId: session.user.id,
      clientId: req.clientId,
      label: approvedLabel(form, client.clientName),
      scopes: expandBundles(bundles),
      resourcePath: asPath(req.resourcePath),
    });
    // requested_scopes now holds what was approved: this device's tokens get
    // exactly what was ticked here.
    const approved = (await db.execute(sql`
      UPDATE device_authorizations
      SET status = 'approved', user_id = ${session.user.id}, grant_id = ${grant.id}, label = ${grant.label},
          requested_scopes = ${sql.raw(`ARRAY[${bundles.map((b) => `'${b}'`).join(',')}]::text[]`)}
      WHERE id = ${req.deviceAuthorizationId} AND status = 'pending' AND expires_at > now()
      RETURNING id
    `)) as unknown as unknown[];
    if (approved.length === 0) return errorPage(c, 'expired_token', 'the device code expired or was already used');
    return htmlPage(c, 'Connected', '<h1>Connected</h1><p>Return to your device. You can close this page.</p>');
  });
}

/** The device-code branch of /oauth/token (RFC 8628 §3.4, §3.5). */
export async function handleDeviceCodeToken(c: Context, body: URLSearchParams, issuer: string): Promise<Response> {
  const deviceCode = body.get('device_code') ?? '';
  const clientId = body.get('client_id') ?? '';
  if (!deviceCode || !clientId) return err(c, 'invalid_request', 'device_code and client_id required');
  if (!(await getClient(clientId))) return err(c, 'invalid_client', 'unknown client_id');

  const rows = (await db.execute(sql`
    ${SELECT_DEVICE} WHERE device_code_hash = ${hashToken(deviceCode)} AND client_id IS NOT NULL LIMIT 1
  `)) as unknown as DeviceRow[];
  const row = rows[0];
  if (!row) return err(c, 'invalid_grant', 'unknown device_code');
  if (row.clientId !== clientId) return err(c, 'invalid_client', 'device_code was issued to another client');
  if (row.status === 'denied') return err(c, 'access_denied', 'the person denied access');
  if (row.status === 'consumed') return err(c, 'invalid_grant', 'device_code already used');
  if (new Date(row.expiresAt).getTime() <= Date.now()) return err(c, 'expired_token', 'device_code expired');
  if (!sameAudience(issuer, body, row.resourcePath)) {
    return err(c, 'invalid_target', 'resource differs from the authorization');
  }

  // Polling faster than the interval earns slow_down, and the interval
  // grows by 5 s for good (RFC 8628 §3.5).
  const last = row.lastPolledAt === null ? null : new Date(row.lastPolledAt).getTime();
  const tooFast = last !== null && Date.now() - last < row.intervalSeconds * 1000;
  await db.execute(sql`
    UPDATE device_authorizations
    SET last_polled_at = now(), interval_seconds = interval_seconds + ${tooFast ? SLOW_DOWN_SECONDS : 0}
    WHERE id = ${row.id}
  `);
  if (tooFast) return err(c, 'slow_down', `poll at most every ${row.intervalSeconds + SLOW_DOWN_SECONDS} s`);
  if (row.status === 'pending') return err(c, 'authorization_pending', 'waiting for the person to approve');

  if (!row.grantId) return err(c, 'invalid_grant', 'device_code already used or revoked');
  const { grantId } = row;
  const issued = await db.transaction(async (tx) => {
    // Grant first, then the device row: the order revocation takes them in
    // (deleting the grant cascades to this row), so the two never deadlock.
    const grant = await lockGrant(tx, grantId);
    if (!grant) return null;
    const consumed = (await tx.execute(sql`
      UPDATE device_authorizations SET status = 'consumed'
      WHERE id = ${row.id} AND status = 'approved' AND grant_id = ${grantId} AND expires_at > now()
      RETURNING requested_scopes AS "approved"
    `)) as unknown as { approved: string[] }[];
    const done = consumed[0];
    if (!done) return null;
    const approved = done.approved.filter((b): b is ConsentScope => (CONSENT_SCOPES as readonly string[]).includes(b));
    const scopes = scopesWithin(grant, expandBundles(approved));
    return scopes.length === 0 ? null : issueTokens(tx, { grant, scopes });
  });
  if (!issued) return err(c, 'invalid_grant', 'device_code already used or revoked');
  return c.json(issued);
}
