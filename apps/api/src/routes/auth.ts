import type { Hono } from 'hono';
import type { AppDeps, AppVariables } from '../app.ts';
import { serializeCookie, parseCookie, sessionCookieOpts } from '../auth/cookies.ts';
import { makeDisabledOktaAdapter, type OktaAdapter } from '../auth/okta.ts';
import { logger } from '../logger.ts';
import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { createSession, deleteSession } from '../auth/session.ts';
import { SCIM_ID_PREFIX } from './scim.ts';

const DISABLED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Access turned off</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5">
<h1>Your access to Primer is turned off</h1>
<p>Your organization's identity provider has deactivated your account for Primer. Ask your administrator to restore it, then sign in again.</p>
</body></html>`;

const STATE_COOKIE_MAX_AGE_SEC = 10 * 60;            // 10 minutes
const DEFAULT_SESSION_COOKIE = 'primer_sid';
const DEFAULT_STATE_COOKIE = 'primer_auth_state';

interface StateCookiePayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
}

function encodeState(p: StateCookiePayload): string {
  return Buffer.from(JSON.stringify(p), 'utf-8').toString('base64url');
}

function decodeState(raw: string): StateCookiePayload | null {
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf-8');
    const parsed = JSON.parse(json) as Partial<StateCookiePayload>;
    if (
      typeof parsed.state === 'string' &&
      typeof parsed.nonce === 'string' &&
      typeof parsed.codeVerifier === 'string' &&
      typeof parsed.returnTo === 'string'
    ) {
      return parsed as StateCookiePayload;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeReturnTo(input: string | undefined): string {
  if (!input) return '/';
  if (!input.startsWith('/') || input.startsWith('//')) return '/';
  return input;
}


export function registerAuthRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps
): void {
  const adapter: OktaAdapter = deps.oktaAdapter ?? makeDisabledOktaAdapter();
  const sessionCookieName = deps.authCookieName ?? DEFAULT_SESSION_COOKIE;
  const stateCookieName = deps.authStateCookieName ?? DEFAULT_STATE_COOKIE;

  app.get('/auth/login', async (c) => {
    try {
      const { url, state, nonce, codeVerifier } = await adapter.buildAuthorizationUrl();
      const returnTo = sanitizeReturnTo(c.req.query('return_to'));
      const payload = encodeState({ state, nonce, codeVerifier, returnTo });
      const cookie = serializeCookie(stateCookieName, payload, sessionCookieOpts(STATE_COOKIE_MAX_AGE_SEC));
      c.header('set-cookie', cookie);
      return c.redirect(url, 302);
    } catch (err) {
      logger.error({ err }, '/auth/login failed');
      return c.json({ error: 'oidc_unavailable', message: (err as Error).message }, 503);
    }
  });

  app.get('/auth/callback', async (c) => {
    const code = c.req.query('code');
    const receivedState = c.req.query('state');
    const cookieHeader = c.req.header('cookie') ?? null;
    const rawState = parseCookie(cookieHeader, stateCookieName);
    if (!code || !receivedState || !rawState) {
      return c.json({ error: 'invalid_state', message: 'Missing state' }, 400);
    }
    const stored = decodeState(rawState);
    if (!stored) {
      return c.json({ error: 'invalid_state', message: 'Malformed state cookie' }, 400);
    }
    if (stored.state !== receivedState) {
      return c.json({ error: 'invalid_state', message: 'State mismatch' }, 400);
    }

    let claims;
    try {
      claims = await adapter.exchangeCode({
        code,
        state: stored.state,
        nonce: stored.nonce,
        codeVerifier: stored.codeVerifier,
        receivedState,
      });
    } catch (err) {
      logger.error({ err }, '/auth/callback exchange failed');
      return c.json({ error: 'oidc_failure', message: (err as Error).message }, 400);
    }

    // The principal: theirs by `sub` (or the provisional SCIM row it adopted),
    // else a provisional row the identity provider created for this email
    // before their first sign-in (routes/scim.ts), which this sign-in adopts.
    // Refused when the identity provider turned off any of these, or anyone
    // with this email (auth/deprovision.ts disables them together).
    const [known] = (await db.execute(sql`
      SELECT id, oidc_subject, bool_or(disabled_at IS NOT NULL) OVER () AS disabled FROM users
      WHERE id = ${claims.sub} OR oidc_subject = ${claims.sub} OR lower(email) = lower(${claims.email})
      ORDER BY (id = ${claims.sub} OR coalesce(oidc_subject = ${claims.sub}, false)) DESC,
               (id LIKE ${SCIM_ID_PREFIX + '%'} AND oidc_subject IS NULL) DESC, created_at
      LIMIT 1
    `)) as unknown as { id: string; oidc_subject: string | null; disabled: boolean }[];
    if (known?.disabled) {
      return c.html(DISABLED_PAGE, 403);
    }
    const adopt =
      known !== undefined &&
      (known.id === claims.sub ||
        known.oidc_subject === claims.sub ||
        (known.id.startsWith(SCIM_ID_PREFIX) && known.oidc_subject === null));
    const userId = adopt ? known.id : claims.sub;
    await db.execute(sql`
      INSERT INTO users (id, email, display_name)
      VALUES (${userId}, ${claims.email}, ${claims.name})
      ON CONFLICT (id)
      DO UPDATE SET email = EXCLUDED.email, display_name = EXCLUDED.display_name,
                    oidc_subject = CASE WHEN users.id = ${claims.sub} THEN users.oidc_subject ELSE ${claims.sub} END
    `);

    const userAgent = c.req.header('user-agent') ?? null;
    const { id: sid, expiresAt } = await createSession({ userId, userAgent });

    const maxAgeSec = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    const sessionCookie = serializeCookie(sessionCookieName, sid, sessionCookieOpts(maxAgeSec));
    const clearStateCookie = serializeCookie(stateCookieName, '', sessionCookieOpts(0));
    // Hono accepts multiple Set-Cookie headers via append.
    c.header('set-cookie', sessionCookie, { append: true });
    c.header('set-cookie', clearStateCookie, { append: true });
    return c.redirect(stored.returnTo || '/', 302);
  });

  app.post('/auth/logout', async (c) => {
    const cookieHeader = c.req.header('cookie') ?? null;
    const sid = parseCookie(cookieHeader, sessionCookieName);
    if (sid) {
      await deleteSession(sid);
    }
    const clearCookie = serializeCookie(sessionCookieName, '', sessionCookieOpts(0));
    c.header('set-cookie', clearCookie);
    return c.body(null, 204);
  });
}

export { decodeState };
export type { StateCookiePayload };
