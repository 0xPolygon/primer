import type { Database } from '@primer/db';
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

import type { ResourcePath } from './grants.ts';

import { db } from '../../db/client.ts';
import { sanitizeLabel } from '../../lib/actors.ts';
import { hasPrimerBearer } from '../bearer.ts';
import { parseCookie } from '../cookies.ts';
import { isLoopback } from './clients.ts';
import { hashHex } from './tokens.ts';

const REQUEST_TTL_MS = 10 * 60 * 1000;

export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export function htmlPage(c: Context, title: string, body: string, status = 200) {
  // Never framed: a frame could hide where approving sends the access.
  c.header('content-security-policy', "frame-ancestors 'none'");
  c.header('x-frame-options', 'DENY');
  return c.html(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}
body{font-family:system-ui;max-width:38rem;margin:2rem auto;line-height:1.5;padding:0 1rem}
h1{font-size:1.5rem;line-height:1.3}
.note{background:#f4f4f5;padding:.5rem .75rem;border-radius:.25rem;font-size:.9em;color:#27272a}
.warn{background:#fef3c7;padding:.5rem .75rem;border-radius:.25rem;color:#78350f}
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
export async function consentSession(
  c: Context,
  { cookieName, sessions }: { cookieName: string; sessions: Database['sessions'] },
) {
  if (hasPrimerBearer(c.req.header('authorization'))) return null;
  const sid = parseCookie(c.req.header('cookie') ?? null, cookieName);
  const session = sid ? await sessions.lookupSession({ sessionId: sid }) : null;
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
  confirmedAt: Date | string | null;
}

/** Stores a pending consent bound to this session, offering every bundle;
 *  returns the form's CSRF token. */
export async function createConsentRequest(input: {
  sid: string;
  userId: string;
  clientId: string;
  resourcePath: ResourcePath;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}): Promise<string> {
  const csrf = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + REQUEST_TTL_MS);
  await db.execute(sql`
    INSERT INTO oauth_consent_requests
      (id, csrf_hash, session_id, user_id, client_id, redirect_uri, code_challenge, state,
       requested, resource_path, expires_at)
    VALUES (${uuidv7()}, ${hashHex(csrf)}, ${input.sid}, ${input.userId}, ${input.clientId},
            ${input.redirectUri}, ${input.codeChallenge}, ${input.state},
            ${sql.raw(`ARRAY[${CONSENT_SCOPES.map((b) => `'${b}'`).join(',')}]::text[]`)},
            ${input.resourcePath}, ${expiresAt.toISOString()})
  `);
  return csrf;
}

/**
 * Consumes a pending consent: single use, same session, unexpired. A
 * replayed, cross-session or forged form gets null and consumes nothing.
 */
export async function consumeConsentRequest(csrf: string, sid: string): Promise<ConsentRequestRow | null> {
  if (!csrf) return null;
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`
    UPDATE oauth_consent_requests SET consumed_at = now()
    WHERE csrf_hash = ${hashHex(csrf)} AND session_id = ${sid}
      AND consumed_at IS NULL AND expires_at > now()
    RETURNING id, user_id AS "userId", client_id AS "clientId", redirect_uri AS "redirectUri",
              code_challenge AS "codeChallenge", state, requested, resource_path AS "resourcePath",
              confirmed_at AS "confirmedAt"
  `)) as unknown as ConsentRequestRow[];
  return rows[0] ?? null;
}

/**
 * Step 1 for an unverified client: marks the pending consent as confirmed by
 * the person (they started this sign-in), once, same session, unexpired and
 * not yet used. Step 2 is accepted only for a confirmed request.
 */
export async function confirmConsentRequest(csrf: string, sid: string): Promise<{ clientId: string; redirectUri: string } | null> {
  if (!csrf) return null;
  // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
  const rows = (await db.execute(sql`
    UPDATE oauth_consent_requests SET confirmed_at = now()
    WHERE csrf_hash = ${hashHex(csrf)} AND session_id = ${sid}
      AND confirmed_at IS NULL AND consumed_at IS NULL AND expires_at > now()
    RETURNING client_id AS "clientId", redirect_uri AS "redirectUri"
  `)) as unknown as { clientId: string; redirectUri: string }[];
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

interface ConsentView {
  clientName: string;
  verified: boolean;
  redirectUri: string;
  account: { email: string; displayName: string };
  csrf: string;
}

/** Who asks, where approving sends the access, and who is signed in. */
function consentHeader(opts: ConsentView): string {
  const name = sanitizeLabel(opts.clientName);
  const host = new URL(opts.redirectUri).host;
  const loopback = isLoopback(opts.redirectUri);
  const who = opts.verified
    ? `<strong>${esc(name)}</strong>`
    : `An app calling itself &ldquo;${esc(name)}&rdquo; <span class="warn">unverified</span>`;
  const where = loopback
    ? `an app on this computer (<code>${esc(host)}</code>)`
    : `<code>${esc(host)}</code>`;
  return `<h1>${who} wants access to your Primer documents.</h1>
<p class="warn">Approving sends this access to <strong>${where}</strong>.${opts.verified ? '' : ' Primer has not checked who runs it.'}</p>
${loopback ? '<p class="warn">This app returns to a program on your own computer (localhost). Only approve if you started this sign-in from an app on this computer.</p>\n' : ''}<p>Signed in as <strong>${esc(opts.account.displayName)}</strong> (${esc(opts.account.email)}).</p>
<p class="note">If you weren&rsquo;t expecting this prompt, or don&rsquo;t recognise that address, click <strong>Deny</strong>.</p>`;
}

/** Step 1 for an unverified client: the person confirms they started this
 *  sign-in before any permission is offered. Continue stays disabled until
 *  the box is ticked (without script, the box is required); the server
 *  refuses it unticked too. */
export function renderClientStep(c: Context, opts: ConsentView) {
  return htmlPage(
    c,
    'Authorize access to Primer',
    `${consentHeader(opts)}
<form method="POST" action="/oauth/consent/confirm">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}">
<label><input type="checkbox" name="started_here" value="on" id="started_here" required> I started this sign-in myself</label>
<button class="primary" type="submit" id="continue">Continue</button>
<button type="submit" name="decision" value="deny" formaction="/oauth/consent" formnovalidate>Deny</button>
</form>
<script>
(function () {
  var box = document.getElementById('started_here');
  var go = document.getElementById('continue');
  go.disabled = !box.checked;
  box.addEventListener('change', function () { go.disabled = !box.checked; });
})();
</script>`,
  );
}

/** The permissions page (step 2 for an unverified client, the only page for
 *  a verified one). It offers every bundle, whatever the client asked
 *  for: read, write and share ticked, share_external and delete not, plus a
 *  Full access switch. Anyone can register a loopback client under any name,
 *  so the name is marked unverified unless it is a known client, and the
 *  callback host, where the access goes, is shown first, with a warning when
 *  it is this computer. */
export function renderConsent(c: Context, opts: ConsentView) {
  const name = sanitizeLabel(opts.clientName);
  const boxes = CONSENT_SCOPES
    .map(
      (b) =>
        `<label><input type="checkbox" name="scope" value="${esc(b)}"${TICKED_BY_DEFAULT.includes(b) ? ' checked' : ''}> <strong>${esc(b)}</strong>: ${esc(CONSENT_SCOPE_DESCRIPTIONS[b])}</label>`,
    )
    .join('\n');
  const full = `<label><input type="checkbox" name="full_access" value="on"> <strong>Full access</strong>: everything above</label>`;
  return htmlPage(
    c,
    'Authorize access to Primer',
    `${consentHeader(opts)}
<form method="POST" action="/oauth/consent">
<input type="hidden" name="csrf" value="${esc(opts.csrf)}">
<fieldset><legend>Allow it to</legend>
${boxes}
${full}
</fieldset>
<label>Name this access <input type="text" name="label" maxlength="64" value="${esc(name)}"></label>
<button class="primary" type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
  );
}
