import type { Context } from 'hono';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { ConsentScope } from '@polygonlabs/primer-api-types';
import {
  CONSENT_SCOPES,
  CONSENT_SCOPE_DESCRIPTIONS,
  DEFAULT_CONSENT,
  LEGACY_OAUTH_SCOPE,
  isConsentScope,
} from '@polygonlabs/primer-api-types';
import { db } from '../../db/client.ts';
import { sanitizeLabel } from '../../lib/actors.ts';
import { hasPrimerBearer } from '../bearer.ts';
import { parseCookie } from '../cookies.ts';
import { lookupSession } from '../session.ts';
import type { ResourcePath } from './grants.ts';
import { hashHex } from './tokens.ts';

const REQUEST_TTL_MS = 10 * 60 * 1000;

export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export function htmlPage(c: Context, title: string, body: string, status = 200) {
  return c.html(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}
body{font-family:system-ui;max-width:38rem;margin:2rem auto;line-height:1.5;padding:0 1rem}
h1{font-size:1.5rem;line-height:1.3}
.note{background:#f4f4f5;padding:.5rem .75rem;border-radius:.25rem;font-size:.9em;color:#27272a}
.warn{background:#fef3c7;padding:.5rem .75rem;border-radius:.25rem;color:#78350f}
button:disabled{opacity:.5;cursor:not-allowed}
label{display:block;margin:.35rem 0}button{padding:.5rem 1rem;margin-right:.5rem;font:inherit;border-radius:.375rem}
button.primary{background:#18181b;color:#fff;border:1px solid #18181b}
input[type=text]{width:100%;padding:.4rem;box-sizing:border-box;font:inherit}
@media (prefers-color-scheme:dark){.note{background:#27272a;color:#e4e4e7}.warn{background:#451a03;color:#fde68a}button.primary{background:#fafafa;color:#18181b;border-color:#fafafa}}</style>
${body}`,
    status as 200,
  );
}

export function errorPage(c: Context, error: string, description: string, status = 400) {
  return htmlPage(c, 'Authorization error', `<h1>Authorization error</h1><p><code>${esc(error)}</code>: ${esc(description)}</p>`, status);
}

/**
 * The bundles an OAuth `scope` parameter asks for, in table order; `primer`
 * (the claude.ai connector, pre-bundle clients) and an absent scope stand for
 * the default bundles. Null when it names anything unknown. The consent page
 * offers every bundle whatever was asked; this only decides whether an
 * existing grant already covers the request.
 */
export function requestedBundles(wire: string | null | undefined): ConsentScope[] | null {
  const names = (wire ?? '').split(/\s+/).filter((s) => s.length > 0);
  if (names.length === 0) names.push(LEGACY_OAUTH_SCOPE);
  const asked = new Set<ConsentScope>();
  for (const name of names) {
    if (name === LEGACY_OAUTH_SCOPE) DEFAULT_CONSENT.forEach((b) => asked.add(b));
    else if (isConsentScope(name)) asked.add(name);
    else return null;
  }
  return CONSENT_SCOPES.filter((b) => asked.has(b));
}

/** The signed-in browser session, never a bearer: consent is the person's own act. */
export async function consentSession(c: Context, cookieName: string) {
  if (hasPrimerBearer(c.req.header('authorization'))) return null;
  const sid = parseCookie(c.req.header('cookie') ?? null, cookieName);
  const session = sid ? await lookupSession(sid) : null;
  return session && sid ? { sid, user: session.user } : null;
}

export interface ConsentRequestRow {
  id: string;
  userId: string;
  clientId: string;
  redirectUri: string | null;
  codeChallenge: string | null;
  state: string | null;
  requested: string[];
  resourcePath: string;
  deviceAuthorizationId: string | null;
}

/** Stores a pending consent bound to this session, offering every bundle;
 *  returns the form's CSRF token. */
export async function createConsentRequest(input: {
  sid: string;
  userId: string;
  clientId: string;
  resourcePath: ResourcePath;
  redirectUri?: string;
  codeChallenge?: string;
  state?: string;
  deviceAuthorizationId?: string;
  expiresAt?: Date;
}): Promise<string> {
  const csrf = randomBytes(32).toString('base64url');
  const ttl = new Date(Date.now() + REQUEST_TTL_MS);
  const expiresAt = input.expiresAt && input.expiresAt < ttl ? input.expiresAt : ttl;
  await db.execute(sql`
    INSERT INTO oauth_consent_requests
      (id, csrf_hash, session_id, user_id, client_id, redirect_uri, code_challenge, state,
       requested, resource_path, device_authorization_id, expires_at)
    VALUES (${uuidv7()}, ${hashHex(csrf)}, ${input.sid}, ${input.userId}, ${input.clientId},
            ${input.redirectUri ?? null}, ${input.codeChallenge ?? null}, ${input.state ?? null},
            ${sql.raw(`ARRAY[${CONSENT_SCOPES.map((b) => `'${b}'`).join(',')}]::text[]`)},
            ${input.resourcePath}, ${input.deviceAuthorizationId ?? null}, ${expiresAt.toISOString()})
  `);
  return csrf;
}

/**
 * Consumes a pending consent: single use, same session, unexpired, and of
 * the given kind (auth-code or device). A replayed, cross-session or forged
 * form gets null and consumes nothing.
 */
export async function consumeConsentRequest(
  csrf: string,
  sid: string,
  kind: 'code' | 'device',
): Promise<ConsentRequestRow | null> {
  if (!csrf) return null;
  const rows = (await db.execute(sql`
    UPDATE oauth_consent_requests SET consumed_at = now()
    WHERE csrf_hash = ${hashHex(csrf)} AND session_id = ${sid}
      AND consumed_at IS NULL AND expires_at > now()
      AND device_authorization_id IS ${kind === 'device' ? sql`NOT NULL` : sql`NULL`}
    RETURNING id, user_id AS "userId", client_id AS "clientId", redirect_uri AS "redirectUri",
              code_challenge AS "codeChallenge", state, requested, resource_path AS "resourcePath",
              device_authorization_id AS "deviceAuthorizationId"
  `)) as unknown as ConsentRequestRow[];
  return rows[0] ?? null;
}

/**
 * The bundles the person approved: the ticked ones, or every offered one
 * under "Full access". Null when a ticked bundle was not offered.
 */
export function approvedBundles(form: URLSearchParams, offered: readonly string[]): ConsentScope[] | null {
  const ticked = form.get('full_access') === 'on' ? [...offered] : form.getAll('scope');
  const out: ConsentScope[] = [];
  for (const b of ticked) {
    if (!isConsentScope(b) || !offered.includes(b)) return null;
    if (!out.includes(b)) out.push(b);
  }
  return CONSENT_SCOPES.filter((b) => out.includes(b));
}

/** The grant's name: what the person typed, else the client's name. */
export function approvedLabel(form: URLSearchParams, clientName: string): string {
  return sanitizeLabel(form.get('label') ?? '') || sanitizeLabel(clientName);
}

const TICKED_BY_DEFAULT: readonly ConsentScope[] = DEFAULT_CONSENT;

/** The consent page for both the auth-code and the device flow. It offers
 *  every bundle, whatever the client asked for: read, write and share ticked,
 *  share_external and delete not, plus a Full access switch. */
export function renderConsent(
  c: Context,
  opts: {
    action: string;
    clientName: string;
    account: { email: string; displayName: string };
    csrf: string;
    /** Device flow: the client and its label are self-asserted by the device. */
    unverifiedLabel: boolean;
    clientLabel?: string | null;
    userCode?: string;
    /** Device flow: where the sign-in was started. Asking for it turns on the
     *  "I started this sign-in myself" confirmation. */
    requesterIp?: string;
  },
) {
  const name = sanitizeLabel(opts.clientName);
  const clientLabel = opts.clientLabel ? sanitizeLabel(opts.clientLabel) : '';
  const boxes = CONSENT_SCOPES
    .map(
      (b) =>
        `<label><input type="checkbox" name="scope" value="${esc(b)}"${TICKED_BY_DEFAULT.includes(b) ? ' checked' : ''}> <strong>${esc(b)}</strong>: ${esc(CONSENT_SCOPE_DESCRIPTIONS[b])}</label>`,
    )
    .join('\n');
  const full = `<label><input type="checkbox" name="full_access" value="on"> <strong>Full access</strong>: everything above</label>`;
  const device = opts.unverifiedLabel
    ? `<p class="note">The device supplies the app name${clientLabel ? ` and its own label, &ldquo;${esc(clientLabel)}&rdquo;` : ''}; Primer has not verified them.${
        opts.userCode ? ` Check that your device shows the code <strong>${esc(opts.userCode)}</strong>.` : ''
      }</p>${opts.requesterIp ? `\n<p>Sign-in started from IP address <strong>${esc(opts.requesterIp)}</strong>.</p>` : ''}`
    : '';
  // Allow stays disabled until the person confirms; the server checks it too.
  const confirm = opts.requesterIp !== undefined;
  const started = confirm
    ? `<label class="warn"><input type="checkbox" name="started_here" value="on" onchange="document.getElementById('allow').disabled=!this.checked"> I started this sign-in myself, on my own device</label>`
    : '';
  return htmlPage(
    c,
    'Authorize access to Primer',
    `<h1>An app calling itself &ldquo;${esc(name)}&rdquo; wants access to your Primer documents.</h1>
<p>Signed in as <strong>${esc(opts.account.displayName)}</strong> (${esc(opts.account.email)}).</p>
${device}
<p class="note">If you weren&rsquo;t expecting this prompt, click <strong>Deny</strong>.</p>
<form method="POST" action="${esc(opts.action)}">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}">
<fieldset><legend>Allow it to</legend>
${boxes}
${full}
</fieldset>
<label>Name this access <input type="text" name="label" maxlength="64" value="${esc(name)}"></label>
${started}
<button class="primary" id="allow" type="submit" name="decision" value="allow"${confirm ? ' disabled' : ''}>Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
  );
}
