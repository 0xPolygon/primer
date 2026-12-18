import type { Hono } from 'hono';

import { sql } from 'drizzle-orm';

import { AuthCallbackQuery, ReturnTo } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type {OktaAdapter} from '../auth/okta.ts';
import type { Refusal } from '../lib/validate.ts';

import { serializeCookie, parseCookie, sessionCookieOpts } from '../auth/cookies.ts';
import { makeDisabledOktaAdapter  } from '../auth/okta.ts';
import { claimMarksServiceAccount } from '../auth/serviceAccountClaim.ts';
import { createSession, deleteSession } from '../auth/session.ts';
import { db } from '../db/client.ts';
import { validate } from '../lib/validate.ts';
import { logger } from '../logger.ts';
import { SERVICE_ACCOUNT_ID_PREFIX } from './serviceAccounts.ts';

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
      const returnTo = ReturnTo.parse(c.req.query('return_to'));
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
    const missingState: Refusal = { status: 400, body: { error: 'invalid_state', message: 'Missing state' } };
    const query = await validate(c, {
      schema: AuthCallbackQuery,
      value: { code: c.req.query('code'), state: c.req.query('state') },
      refusal: missingState,
    });
    if (!query.ok) return query.response;
    const { code, state: receivedState } = query.data;
    const cookieHeader = c.req.header('cookie') ?? null;
    const rawState = parseCookie(cookieHeader, stateCookieName);
    if (!rawState) {
      return c.json(missingState.body, missingState.status);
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

    // Ids with the service-account prefix belong to the accounts an admin creates, which cannot
    // sign in. Refusing the prefix here is what makes that true for any identity provider, so a
    // subject that matches one can neither start a session as it nor overwrite its email.
    if (claims.sub.startsWith(SERVICE_ACCOUNT_ID_PREFIX)) {
      logger.warn({ subject: claims.sub }, '/auth/callback refused a subject in the service-account id space');
      return c.json(
        { error: 'subject_not_allowed', message: 'This subject is reserved for service accounts' },
        403,
      );
    }

    // Upsert user. The claim only ever sets is_service_account: a sign-in without it, or
    // after the setting is removed, leaves an existing flag alone. `prior` reads the row as
    // it was before this statement, so the false-to-true change is known without a second query.
    const markAsServiceAccount = claimMarksServiceAccount(
      claims.serviceAccountClaim,
      deps.serviceAccountClaim,
    );
    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
    const upserted = (await db.execute(sql`
      WITH prior AS (
        SELECT is_service_account FROM users WHERE id = ${claims.sub}
      ),
      upserted AS (
        INSERT INTO users (id, email, display_name, is_service_account)
        VALUES (${claims.sub}, ${claims.email}, ${claims.name}, ${markAsServiceAccount})
        ON CONFLICT (id)
        DO UPDATE SET
          email = EXCLUDED.email,
          display_name = EXCLUDED.display_name,
          is_service_account = users.is_service_account OR EXCLUDED.is_service_account
        RETURNING is_service_account
      )
      SELECT upserted.is_service_account AS is_service_account,
             COALESCE((SELECT is_service_account FROM prior), false) AS was_service_account
      FROM upserted
    `)) as unknown as Array<{ is_service_account: boolean; was_service_account: boolean }>;
    if (upserted[0]?.is_service_account && !upserted[0].was_service_account) {
      logger.info({ userId: claims.sub }, 'sign-in flagged the user as a service account');
    }

    const userAgent = c.req.header('user-agent') ?? null;
    const { id: sid, expiresAt } = await createSession({ userId: claims.sub, userAgent });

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
    // Resolving this request may have slid the session; the sign-out must not
    // send its cookie back after clearing it.
    c.set('setCookie', undefined);
    const clearCookie = serializeCookie(sessionCookieName, '', sessionCookieOpts(0));
    c.header('set-cookie', clearCookie);
    return c.body(null, 204);
  });
}

export { decodeState };
export type { StateCookiePayload };
