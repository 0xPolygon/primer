// @ts-check
// The y/hub auth plugin for Primer. Primer is the one source of truth for who
// may open a live document: every question goes to its internal permissions
// endpoint, and nothing is cached, so a recheck (yhub.recheckAuth) always sees
// the current ACL.
//
// Two kinds of caller:
// - Primer itself (hub-client.ts), recognised by the shared internal secret.
//   It gets full access and may act as a named user (x-primer-actor), so agent
//   edits are attributed to the agent, not to the service.
// - Browsers and agents, by the cookie, Authorization or proxy identity header they sent. The
//   plugin forwards those to Primer unchanged and keeps them in authInfo:
//   authenticate cannot run again on a recheck, so the recheck re-forwards
//   them and a signed-out session or revoked token loses the socket.

import { createHash, timingSafeEqual } from 'node:crypto';
import { apiError, createAuthPlugin } from '@y/hub';

export const INTERNAL_HEADER = 'x-primer-internal';
export const ACTOR_HEADER = 'x-primer-actor';
/** The userid of Primer's own calls that act as nobody in particular. */
export const INTERNAL_USERID = 'primer';
/** y/hub's recommended bound on every plugin call (its default). */
export const AUTH_TIMEOUT_MS = 10_000;

/** @type {import('@y/hub/permissions').DocumentPermissionsV1} */
const INTERNAL_DOCUMENT_GRANT = {
  type: 'permissions:document:v1',
  ydoc: 'cru-',
  awareness: '-ru-',
  history: { from: 0, rollback: true, prune: true, version: 'crud', publish: true },
  delete: ['soft', 'hard'],
  endpoint: { '*': 'crud' },
};

/** @param {string} value */
const digest = (value) => createHash('sha256').update(value, 'utf8').digest();

/** uws answers '' for an absent header or query attribute. @param {string} value */
const present = (value) => (value === '' ? undefined : value);

/**
 * @param {{ primerUrl: string, secret: string, org: string, identityHeader?: string, timeout?: number }} opts
 *   `identityHeader`: Primer's PROXY_AUTH_HEADER under AUTH_MODE=proxy (the
 *   signed identity JWT the sign-in proxy adds), forwarded like the cookie.
 */
export function createPrimerAuth({ primerUrl, secret, org, identityHeader, timeout = AUTH_TIMEOUT_MS }) {
  const identityName = identityHeader?.toLowerCase();
  if (!secret) throw new Error('PRIMER_INTERNAL_SECRET must be set');
  if (!primerUrl) throw new Error('PRIMER_INTERNAL_URL must be set');
  const secretDigest = digest(secret);

  /** @param {string|undefined} value */
  const isInternal = (value) => value !== undefined && timingSafeEqual(digest(value), secretDigest);

  /**
   * Asks Primer who the forwarded credential is and, with a document, what it
   * may do there. No access is a value (`permissions: null`); only an outage
   * throws, which y/hub turns into a retryable 503 / 1013.
   *
   * @param {{ cookie?: string, authorization?: string, identity?: string }} credential
   * @param {string} [documentId]
   * @param {string} [branch]
   * @returns {Promise<{ userid: string|null, permissions: any }>}
   */
  async function ask(credential, documentId, branch) {
    const url = new URL('/internal/live/permissions', primerUrl);
    if (documentId) url.searchParams.set('documentId', documentId);
    if (documentId && branch) url.searchParams.set('branch', branch);
    /** @type {Record<string, string>} */
    const headers = { [INTERNAL_HEADER]: secret, accept: 'application/json' };
    if (credential.cookie) headers.cookie = credential.cookie;
    if (credential.authorization) headers.authorization = credential.authorization;
    if (identityName && credential.identity) headers[identityName] = credential.identity;
    const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    if (!res.ok) {
      // A 401 here means the two sides disagree on the secret: a deploy
      // mistake, so it fails loudly as an outage rather than denying quietly.
      throw apiError(503, `primer permissions answered ${res.status}`, { code: 'auth-unavailable' });
    }
    const body = await res.json();
    return { userid: typeof body.userid === 'string' ? body.userid : null, permissions: body.permissions ?? null };
  }

  const Auth = createAuthPlugin(
    {
      authenticate: async (_yhub, req) => {
        // Read everything off the live uws request before the first await.
        const internal = present(req.getHeader(INTERNAL_HEADER));
        const actor = present(req.getHeader(ACTOR_HEADER));
        const cookie = present(req.getHeader('cookie'));
        const authorization = present(req.getHeader('authorization'));
        const identity = identityName ? present(req.getHeader(identityName)) : undefined;
        // On a socket, `customAttributions` labels every edit it sends; on the
        // history reads it only asks for those labels in the answer.
        const isSocket = req.getUrl().startsWith('/api/ws/');
        const customAttributions = isSocket ? present(req.getQuery('customAttributions') ?? '') : undefined;

        if (internal !== undefined) {
          if (!isInternal(internal)) throw apiError(401, 'invalid internal credential');
          return { userid: actor ?? INTERNAL_USERID, internal: true };
        }
        // Attribution keys (source, actor, run) are Primer's to set: a client
        // labelling its own edits could fake agent authorship or make a run
        // undo take human edits with it.
        if (customAttributions !== undefined) throw apiError(403, 'customAttributions are set by Primer only');
        // Even with no credential Primer decides (its dev mock sign-in needs none).
        const { userid } = await ask({ cookie, authorization, identity });
        if (!userid) return null;
        /** @type {{ userid: string, cookie?: string, authorization?: string, identity?: string }} */
        const authInfo = { userid };
        if (cookie) authInfo.cookie = cookie;
        if (authorization) authInfo.authorization = authorization;
        // A proxy identity token is short-lived: a recheck after it expires
        // closes the socket, and the browser reconnects with a fresh one.
        if (identity) authInfo.identity = identity;
        return authInfo;
      },

      getDocumentPermissions: async (_yhub, docRefs, authInfo) => {
        if (authInfo === null) return null;
        if (authInfo.internal) return docRefs.map((resource) => ({ resource, permissions: INTERNAL_DOCUMENT_GRANT }));
        return Promise.all(
          docRefs.map(async (resource) => {
            // Browsers work on Primer's own org only; Primer decides per branch
            // (main, and the suggestion branch) and refuses any other.
            if (resource.org !== org) return { resource, permissions: null };
            const answer = await ask(authInfo, resource.docid, resource.branch);
            // The credential now resolving to someone else counts as revoked.
            const permissions = answer.userid === authInfo.userid ? answer.permissions : null;
            return { resource, permissions };
          }),
        );
      },

      // No browser route of these scopes is served; Primer may use them.
      getBranchPermissions: async (_yhub, branches, authInfo) =>
        authInfo?.internal ? branches.map((resource) => ({ resource, permissions: { type: 'permissions:branch:v1', endpoint: { '*': 'crud' } } })) : null,
      getOrgPermissions: async (_yhub, orgs, authInfo) =>
        authInfo?.internal ? orgs.map((resource) => ({ resource, permissions: { type: 'permissions:org:v1', endpoint: { '*': 'crud' } } })) : null,
      getGlobalPermissions: async (_yhub, authInfo) =>
        authInfo?.internal ? { type: 'permissions:global:v1', orgs: [org], endpoint: { '*': 'crud' } } : null,
    },
    { timeout },
  );
  return Auth;
}
