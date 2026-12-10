import type { ProvenanceDTO } from '@polygonlabs/primer-api-types';
import { logger } from '../logger.ts';

// The one place in Primer that knows y/hub's REST API (with the auth plugin in
// packages/yhub-auth). Every call is server to server: YHUB_URL, with Primer's
// internal credential, which the plugin grants full access. Nothing here holds
// a document past the call.

/** Who a Primer write is by (live/service.ts attributionFor): the principal,
 *  the run, and how it acted (`via`: a session or which authorization, and the
 *  agent it named). Facts only, as the write record stores them. */
export type HubAttribution = { actorId: string; runId?: string; via: ProvenanceDTO };

/** Shared with packages/yhub-auth/src/plugin.js. */
export const INTERNAL_HEADER = 'x-primer-internal';
export const ACTOR_HEADER = 'x-primer-actor';

/** Custom attribution keys stamped on every Primer write (and filtered on by run undo). */
const ATTR_ACTOR = 'actor';
const ATTR_RUN = 'run';
const ATTR_KIND = 'kind';
const ATTR_AUTH = 'auth';
const ATTR_LABEL = 'label';
const ATTR_AGENT = 'agent';
const ATTR_AGENT_LABEL = 'agent-label';

const CALL_TIMEOUT_MS = 30_000;
/** Rechecks run inside ACL handlers: keep them from stalling the request. */
const RECHECK_TIMEOUT_MS = 2_000;

export function hubRoom(documentId: string): string {
  return `${process.env.HUB_ORG || 'primer'}/${documentId}`;
}

/**
 * The y/hub branch every suggestion of a document lives on: one shared
 * branch, forked from `main` on first use (see syncSuggestionBranch).
 */
export const SUGGESTION_BRANCH = 'suggestions';

/** `?branch=` for a doc-scoped REST route; `main` is y/hub's default and is left implicit. */
function branchQuery(branch: string | undefined, first = '?'): string {
  return branch && branch !== 'main' ? `${first}branch=${encodeURIComponent(branch)}` : '';
}

function hubConfig(): { url: string; secret: string } | null {
  const url = process.env.YHUB_URL;
  const secret = process.env.PRIMER_INTERNAL_SECRET;
  return url && secret ? { url: url.replace(/\/$/, ''), secret } : null;
}

/** Whether live documents are configured (YHUB_URL and PRIMER_INTERNAL_SECRET). */
export function hubConfigured(): boolean {
  return hubConfig() !== null;
}

function requireHub(): { url: string; secret: string } {
  const hub = hubConfig();
  if (!hub) throw new Error('live documents are not configured (YHUB_URL, PRIMER_INTERNAL_SECRET)');
  return hub;
}

/** y/hub could not answer (down, timed out, or a 5xx): worth retrying. */
export class HubUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubUnavailableError';
  }
}

async function call(
  hub: { url: string; secret: string },
  method: string,
  path: string,
  opts: { body?: unknown; actorId?: string; timeoutMs?: number } = {},
): Promise<Response> {
  const headers: Record<string, string> = { [INTERNAL_HEADER]: hub.secret, accept: 'application/json' };
  if (opts.actorId) headers[ACTOR_HEADER] = opts.actorId;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${hub.url}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? CALL_TIMEOUT_MS),
    });
  } catch (err) {
    throw new HubUnavailableError(`y/hub ${method} ${path.split('?')[0]} failed: ${String(err)}`);
  }
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      detail = `${body.code ?? ''} ${body.error ?? ''}`.trim();
    } catch {
      // not json: the status says enough
    }
    const message = `y/hub ${method} ${path.split('?')[0]} answered ${res.status}${detail ? `: ${detail}` : ''}`;
    throw res.status >= 500 ? new HubUnavailableError(message) : new Error(message);
  }
  return res;
}

function attributions(by: HubAttribution): { k: string; v: string }[] {
  const out = [
    { k: ATTR_ACTOR, v: by.actorId },
    { k: ATTR_KIND, v: by.via.kind },
  ];
  if (by.runId) out.push({ k: ATTR_RUN, v: by.runId });
  if (by.via.authId) out.push({ k: ATTR_AUTH, v: by.via.authId });
  if (by.via.label) out.push({ k: ATTR_LABEL, v: by.via.label });
  if (by.via.agent) out.push({ k: ATTR_AGENT, v: by.via.agent.id }, { k: ATTR_AGENT_LABEL, v: by.via.agent.label });
  return out;
}

/** The current gc'd document (of `branch`, default main), as one Yjs v14 update (v1 encoding: `Y.applyUpdate`). */
export async function getDocState(documentId: string, branch?: string): Promise<Uint8Array> {
  const res = await call(requireHub(), 'GET', `/api/ydoc/v1/${hubRoom(documentId)}${branchQuery(branch)}`);
  const { doc } = (await res.json()) as { doc: string };
  return new Uint8Array(Buffer.from(doc, 'base64'));
}

/**
 * Appends `update` (v1 encoding: `Y.encodeStateAsUpdate`) (send a delta against getDocState, not the whole document)
 * as `by`. It merges with whatever humans typed meanwhile: there is no
 * revision guard.
 */
export async function patchDoc(documentId: string, update: Uint8Array, by: HubAttribution, branch?: string): Promise<void> {
  await call(requireHub(), 'PATCH', `/api/ydoc/v1/${hubRoom(documentId)}${branchQuery(branch)}`, {
    actorId: by.actorId,
    body: { update: Buffer.from(update).toString('base64'), customAttributions: attributions(by) },
  });
}

/** Undoes every change attributed to `runId` (its inserts and its deletes), as `by`. */
export async function rollbackRun(documentId: string, runId: string, by: HubAttribution): Promise<void> {
  await call(requireHub(), 'POST', `/api/rollback/v1/${hubRoom(documentId)}`, {
    actorId: by.actorId,
    body: {
      withCustomAttributions: [{ k: ATTR_RUN, v: runId }],
      customAttributions: [...attributions(by), { k: 'undo-run', v: runId }],
    },
  });
}

/** What a browser's "restore this version" may ask: a time range and/or content ids, never an attribution filter. */
export type RestoreRequest = { from?: number; to?: number; contentIds?: Uint8Array };

/**
 * Restores the document to a version for a person (BlockNote's version
 * sidebar): y/hub's rollback with only `from`/`to`/`contentIds`, attributed
 * to `by`. Attribution-filtered rollback (run undo) stays rollbackRun's.
 */
export async function restoreToVersion(documentId: string, restore: RestoreRequest, by: HubAttribution): Promise<void> {
  const body: Record<string, unknown> = { customAttributions: attributions(by) };
  if (restore.from !== undefined) body.from = restore.from;
  if (restore.to !== undefined) body.to = restore.to;
  if (restore.contentIds !== undefined) body.contentIds = Buffer.from(restore.contentIds).toString('base64');
  await call(requireHub(), 'POST', `/api/rollback/v1/${hubRoom(documentId)}`, { actorId: by.actorId, body });
}

/**
 * Erases the live document for good (y/hub hard delete): rows, blobs and
 * history, on main and on the suggestion branch (y/hub deletes per branch).
 * For the expired-document purge, which calls it only for live documents:
 * without y/hub configured it throws, so the purge keeps the row and retries
 * rather than losing the only pointer to the room.
 */
export async function deleteDoc(documentId: string): Promise<void> {
  const hub = requireHub();
  await call(hub, 'DELETE', `/api/ydoc/v1/${hubRoom(documentId)}?hard=true`);
  await call(hub, 'DELETE', `/api/ydoc/v1/${hubRoom(documentId)}?hard=true&branch=${SUGGESTION_BRANCH}`);
}

/**
 * Makes y/hub re-ask Primer about every socket open on the document (main
 * and suggestion branch), on every y/hub server; those that lost access close
 * with 4401. Call it after any ACL, visibility or deletion change. Never
 * throws: the change it follows is already committed, and a socket left open
 * is closed on its next connect.
 */
export async function recheckAccess(documentId: string): Promise<boolean> {
  const hub = hubConfig();
  if (!hub) return true;
  let ok = true;
  for (const branch of [undefined, SUGGESTION_BRANCH]) {
    try {
      await call(hub, 'POST', `/api/recheckAuth/v1/${hubRoom(documentId)}${branchQuery(branch)}`, { timeoutMs: RECHECK_TIMEOUT_MS });
    } catch (err) {
      logger.warn({ documentId, branch, error: String(err) }, 'live: access recheck failed');
      ok = false;
    }
  }
  return ok;
}

/**
 * Live documents changed after `since` (y/hub's stream clock, unix ms; 0 for
 * everything), by any writer: humans over the socket, agents through patchDoc,
 * and deletions. One page, oldest first; a document may repeat across pages,
 * never be missed. Store `cursor` and pass it back as the next `since`; you
 * are caught up when it comes back unchanged.
 */
export async function listUpdatedDocs(since: number): Promise<{ documentIds: string[]; cursor: number }> {
  const org = process.env.HUB_ORG || 'primer';
  const res = await call(requireHub(), 'GET', `/api/updated/v1/${org}?since=${since}`);
  const { docs, next } = (await res.json()) as { docs: { docid: string; branch: string; t: number }[]; next: number };
  const documentIds = [...new Set(docs.filter((d) => d.branch === 'main').map((d) => d.docid))];
  return { documentIds, cursor: next };
}
