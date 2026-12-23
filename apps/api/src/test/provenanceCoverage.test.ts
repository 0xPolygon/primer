
import { seedUserRows, setUserProfile } from '@primer/db/testing';
import { describe, it, expect } from 'vitest';

import type {EventRowDTO, EventsListResponse, PrimerEventType, UploadResponse} from '@polygonlabs/primer-api-types';

import {
  expandBundles,
  PRIMER_EVENT_NAMESPACE




} from '@polygonlabs/primer-api-types';

import type {App} from './credentials.ts';

import { ROUTE_SCOPES } from '../auth/scopes.ts';
import { TOOL_NAMES } from '../mcp/tools.ts';
import { getTestDatabase } from '../testing/database.ts';
import { bearer, seedGrant, seedKey, withCredentialApp  } from './credentials.ts';
import { asUser, asUserJson } from './harness.ts';

const db = getTestDatabase();

/**
 * D7: every write a token can make leaves a record of which authorization
 * made it, readable from the events API: the event it wrote, or else a
 * `primer` record event. COVERED drives
 * each write route and MCP write tool through one API key and reads back the
 * `via` it left. Two lists hold the only token-callable writes with no
 * document record, each checked below: SELF, a bearer revoking its own
 * credential, which is all it may revoke; and PERSONAL, the caller's own
 * folders and filing documents in them: no one else sees them, and filing
 * changes nothing anyone can see or do. A write in none of them fails the test.
 */

const ANCHOR = { type: 'text-range', selectorText: 't', prefix: '', suffix: '', containerPath: 'body' };
const OWNER = 'prov-owner';
const PEER = 'prov-peer';
const ALL = expandBundles(['read', 'write', 'share', 'share_external', 'delete']);

interface State {
  documentId: string;
  versionId: string;
  threadId: string;
  commentId: string;
  recipientId: string;
}

/** Writes through `headers`; returns the `via` values the write left. */
type Step = (app: App, headers: Record<string, string>, s: State) => Promise<unknown[]>;

function form(title?: string): FormData {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
  if (title) fd.append('title', title);
  return fd;
}

const noJson = ({ 'content-type': _c, ...rest }: Record<string, string>) => rest;

async function ok(res: Response | Promise<Response>): Promise<Response> {
  const r = await res;
  if (r.status >= 300) throw new Error(`${r.status} ${await r.text()}`);
  return r;
}

async function mcpCall(app: App, headers: Record<string, string>, name: string, args: Record<string, unknown>) {
  const res = await ok(
    app.request('/mcp', {
      method: 'POST',
      headers: { ...headers, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const text = await res.text();
  const data = text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data: ')).pop()!.slice(6);
  const { result } = JSON.parse(data) as { result: { isError?: boolean; content: { text: string }[] } };
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

const json = (app: App, headers: Record<string, string>, method: string, path: string, body?: unknown) =>
  ok(app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));

/** Every `primer` event on the document, as the events API returns it. */
async function primerEvents(app: App, headers: Record<string, string>, documentId: string): Promise<EventRowDTO[]> {
  const res = await ok(app.request(`/api/documents/${documentId}/events?namespace=${PRIMER_EVENT_NAMESPACE}`, { headers }));
  return ((await res.json()) as EventsListResponse).events;
}

/** The `via` of the newest `primer` event of `type` on the document (and
 *  on `versionId`, where the type recurs per version). */
async function recorded(app: App, h: Record<string, string>, documentId: string, type: PrimerEventType, versionId?: string) {
  const rows = (await primerEvents(app, h, documentId)).filter(
    (e) => e.type === type && (versionId === undefined || e.versionId === versionId),
  );
  expect(rows.length, type).toBeGreaterThan(0);
  return [rows[rows.length - 1].via];
}

// Ordered: later steps use the state earlier ones leave.
const COVERED: Record<string, Step> = {
  'POST /api/upload': async (app, h, s) => {
    const res = await ok(app.request('/api/upload', { method: 'POST', headers: noJson(h), body: form('Doc') }));
    ({ documentId: s.documentId, versionId: s.versionId } = (await res.json()) as UploadResponse);
    return recorded(app, h, s.documentId, 'document-created');
  },
  'POST /api/documents/:docId/versions': async (app, h, s) => {
    const res = await ok(app.request(`/api/documents/${s.documentId}/versions`, { method: 'POST', headers: noJson(h), body: form() }));
    s.versionId = ((await res.json()) as { versionId: string }).versionId;
    return recorded(app, h, s.documentId, 'version-added', s.versionId);
  },
  'PATCH /api/documents/:docId': async (app, h, s) => {
    await json(app, h, 'PATCH', `/api/documents/${s.documentId}`, { title: 'Renamed', visibility: 'org' });
    return [
      ...(await recorded(app, h, s.documentId, 'document-updated')),
      ...(await recorded(app, h, s.documentId, 'visibility-changed')),
    ];
  },
  'PATCH /api/versions/:versionId': async (app, h, s) => {
    await json(app, h, 'PATCH', `/api/versions/${s.versionId}`, { versionNote: 'note' });
    return recorded(app, h, s.documentId, 'version-note-updated');
  },
  'POST /api/versions/:versionId/threads': async (app, h, s) => {
    const res = await json(app, h, 'POST', `/api/versions/${s.versionId}/threads`, { anchor: ANCHOR, body: 'opening' });
    s.threadId = ((await res.json()) as { id: string }).id;
    return recorded(app, h, s.documentId, 'thread-created', s.versionId);
  },
  'POST /api/threads/:threadId/comments': async (app, h, s) => {
    const res = await json(app, h, 'POST', `/api/threads/${s.threadId}/comments`, { body: 'reply' });
    s.commentId = ((await res.json()) as { comment: { id: string } }).comment.id;
    return recorded(app, h, s.documentId, 'comment-created');
  },
  'POST /api/threads/:threadId/resolve': async (app, h, s) => {
    await json(app, h, 'POST', `/api/threads/${s.threadId}/resolve`);
    return recorded(app, h, s.documentId, 'thread-resolved');
  },
  // The resolve's record outlives the reopen that clears the row.
  'POST /api/threads/:threadId/reopen': async (app, h, s) => {
    await json(app, h, 'POST', `/api/threads/${s.threadId}/reopen`);
    return [
      ...(await recorded(app, h, s.documentId, 'thread-reopened')),
      ...(await recorded(app, h, s.documentId, 'thread-resolved')),
    ];
  },
  'PATCH /api/comments/:commentId': async (app, h, s) => {
    await json(app, h, 'PATCH', `/api/comments/${s.commentId}`, { body: 'edited' });
    return recorded(app, h, s.documentId, 'comment-edited');
  },
  'DELETE /api/comments/:commentId': async (app, h, s) => {
    await json(app, h, 'DELETE', `/api/comments/${s.commentId}`);
    return recorded(app, h, s.documentId, 'comment-deleted');
  },
  'POST /api/comments/:commentId/restore': async (app, h, s) => {
    await json(app, h, 'POST', `/api/comments/${s.commentId}/restore`);
    return recorded(app, h, s.documentId, 'comment-restored');
  },
  'POST /api/documents/:documentId/events': async (app, h, s) => {
    const res = await json(app, h, 'POST', `/api/documents/${s.documentId}/events`, {
      events: [{ namespace: 'padd', type: 'rest', payload: {}, audience: 'artifact' }],
    });
    const [written] = ((await res.json()) as { events: EventRowDTO[] }).events;
    const listed = await ok(app.request(`/api/documents/${s.documentId}/events?namespace=padd`, { headers: h }));
    return [((await listed.json()) as EventsListResponse).events.find((e) => e.id === written.id)?.via];
  },
  'POST /api/documents/:docId/collaborators': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.documentId}/collaborators`, { userId: PEER, role: 'responder' });
    return recorded(app, h, s.documentId, 'collaborator-added');
  },
  'PATCH /api/documents/:docId/collaborators/:userId': async (app, h, s) => {
    await json(app, h, 'PATCH', `/api/documents/${s.documentId}/collaborators/${PEER}`, { role: 'editor' });
    return recorded(app, h, s.documentId, 'collaborator-role-changed');
  },
  'DELETE /api/documents/:docId/collaborators/:userId': async (app, h, s) => {
    await json(app, h, 'DELETE', `/api/documents/${s.documentId}/collaborators/${PEER}`);
    return recorded(app, h, s.documentId, 'collaborator-removed');
  },
  'POST /api/documents/:docId/external-share': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.documentId}/external-share`, {});
    return recorded(app, h, s.documentId, 'external-share-created');
  },
  'POST /api/documents/:docId/external-share/recipients': async (app, h, s) => {
    const res = await json(app, h, 'POST', `/api/documents/${s.documentId}/external-share/recipients`, { email: 'guest@outside.test' });
    s.recipientId = ((await res.json()) as { recipient: { id: string } }).recipient.id;
    return recorded(app, h, s.documentId, 'external-recipient-added');
  },
  'DELETE /api/documents/:docId/external-share/recipients/:recipientId': async (app, h, s) => {
    await json(app, h, 'DELETE', `/api/documents/${s.documentId}/external-share/recipients/${s.recipientId}`);
    return recorded(app, h, s.documentId, 'external-recipient-removed');
  },
  'POST /api/documents/:docId/external-share/publish': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.documentId}/external-share/publish`, { versionId: s.versionId });
    return recorded(app, h, s.documentId, 'external-share-published');
  },
  'DELETE /api/documents/:docId/external-share': async (app, h, s) => {
    await json(app, h, 'DELETE', `/api/documents/${s.documentId}/external-share`);
    return recorded(app, h, s.documentId, 'external-share-revoked');
  },
  // A deleted document's events are not readable; the restore step reads
  // the delete's record once the document is back.
  'DELETE /api/documents/:docId': async (app, h, s) => {
    await json(app, h, 'DELETE', `/api/documents/${s.documentId}`);
    return [];
  },
  'POST /api/documents/:docId/restore': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.documentId}/restore`);
    return [
      ...(await recorded(app, h, s.documentId, 'document-deleted')),
      ...(await recorded(app, h, s.documentId, 'document-restored')),
    ];
  },
  'tool:primer_create_document': async (app, h) => {
    const { documentId } = await mcpCall(app, h, 'primer_create_document', { title: 'M', content: '<p>x</p>', format: 'html' });
    return recorded(app, h, documentId as string, 'document-created');
  },
  'tool:primer_add_version': async (app, h, s) => {
    const { versionId } = await mcpCall(app, h, 'primer_add_version', { documentId: s.documentId, content: '<p>y</p>', format: 'html' });
    return recorded(app, h, s.documentId, 'version-added', versionId as string);
  },
  'tool:primer_send_events': async (app, h, s) => {
    const { events } = (await mcpCall(app, h, 'primer_send_events', {
      documentId: s.documentId,
      events: [{ namespace: 'padd', type: 'tool', payload: {}, audience: 'artifact' }],
    })) as unknown as { events: EventRowDTO[] };
    const listed = await ok(app.request(`/api/documents/${s.documentId}/events?namespace=padd&type=tool`, { headers: h }));
    return [((await listed.json()) as EventsListResponse).events.find((e) => e.id === events[0].id)?.via];
  },
  // Matched by the thread the tool returns: the REST thread step left a
  // thread-created record of its own, which must not stand in for this one.
  'tool:primer_create_thread': async (app, h, s) => {
    const { thread_id: threadId } = await mcpCall(app, h, 'primer_create_thread', { documentId: s.documentId, quote: 'y', body: 'tool' });
    const mine = (await primerEvents(app, h, s.documentId)).filter(
      (e) => e.type === 'thread-created' && (e.payload as { threadId?: string }).threadId === threadId,
    );
    expect(mine).toHaveLength(1);
    return [mine[0].via];
  },
};

/** A bearer may call these only on its own credential. */
const SELF = ['DELETE /api/tokens/:id'];

/** The caller's own folders and filing in them: per person, seen by no one
 *  else, changing nothing anyone can see or do with the document. */
const PERSONAL = [
  'POST /api/folders',
  'PATCH /api/folders/:folderId',
  'DELETE /api/folders/:folderId',
  'PUT /api/documents/:docId/folder',
];

/** MCP tools that only read, listed by name: a new tool is a write until it
 *  is added here or to COVERED. */
const READ_TOOLS: readonly string[] = [
  'primer_whoami',
  'primer_resolve_url',
  'primer_get_document',
  'primer_get_version_content',
  'primer_list_versions',
  'primer_get_comments',
  'primer_list_documents',
  'primer_find_document',
  'primer_get_document_comments',
  'primer_get_all_comments',
  'primer_get_events',
];

function requiredWrites(): string[] {
  const routes = ROUTE_SCOPES.filter((r) => r.method !== 'GET' && r.path !== '/mcp').map((r) => `${r.method} ${r.path}`);
  const tools = TOOL_NAMES.filter((t) => !READ_TOOLS.includes(t)).map((t) => `tool:${t}`);
  return [...routes, ...tools].sort();
}

async function seedPeople(): Promise<void> {
  await seedUserRows({ database: db, rows: [
    { id: OWNER, email: 'prov-owner@x.test', displayName: 'Owner' },
    { id: PEER, email: 'prov-peer@x.test', displayName: 'Peer' },
  ] });
}

describe('write record coverage (D7)', () => {
  it('every write a token can call is covered', () => {
    expect([...Object.keys(COVERED), ...SELF, ...PERSONAL].sort()).toEqual(requiredWrites());
  });

  it('each covered write is recoverable through the API with the key that made it', async () => {
    await seedPeople();
    const key = await seedKey(OWNER, 'padd', ALL);
    const headers = bearer(key.token);
    await withCredentialApp(async (app) => {
      const state = {} as State;
      for (const [name, step] of Object.entries(COVERED)) {
        for (const via of await step(app, headers, state)) {
          expect(via, name).toEqual({ kind: 'api_key', authId: key.id, label: 'padd', agent: null });
        }
      }
    });
  });

  it('a bearer revokes only its own credential', async () => {
    await seedPeople();
    const mine = await seedKey(OWNER, 'mine', ALL);
    const other = await seedKey(OWNER, 'other', ALL);
    await withCredentialApp(async (app) => {
      const del = (path: string) => app.request(path, { method: 'DELETE', headers: bearer(mine.token) });
      const authz = await del(`/api/authorizations/api_key/${other.id}`);
      expect(authz.status).toBe(403);
      expect(((await authz.json()) as { error: string }).error).toBe('session_required');
      expect([403, 404]).toContain((await del(`/api/tokens/${other.id}`)).status);
      expect((await app.request('/api/me', { headers: bearer(other.token) })).status).toBe(200);
      expect((await del(`/api/tokens/${mine.id}`)).status).toBe(200);
      expect((await app.request('/api/me', { headers: bearer(mine.token) })).status).toBe(401);
    });
  });

  it("a bearer's folder writes reach only its principal's own folders, and filing records nothing", async () => {
    await seedPeople();
    const mine = await seedKey(OWNER, 'mine', ALL);
    await withCredentialApp(async (app) => {
      const doc = await ok(app.request('/api/upload', { method: 'POST', headers: asUser(OWNER), body: form('Doc') }));
      const { documentId } = (await doc.json()) as UploadResponse;
      const peerFolder = await json(app, asUser(PEER), 'POST', '/api/folders', { name: 'Peer' });
      const { id: peerId } = (await peerFolder.json()) as { id: string };
      const h = bearer(mine.token);
      const own = await json(app, h, 'POST', '/api/folders', { name: 'Mine' });
      const { id: ownId } = (await own.json()) as { id: string };
      await json(app, h, 'PATCH', `/api/folders/${ownId}`, { name: 'Renamed' });
      const before = await primerEvents(app, asUser(OWNER), documentId);
      await json(app, h, 'PUT', `/api/documents/${documentId}/folder`, { folderId: ownId });
      await json(app, h, 'PUT', `/api/documents/${documentId}/folder`, { folderId: null });
      expect(await primerEvents(app, asUser(OWNER), documentId)).toEqual(before);
      const req = (method: string, path: string, body?: unknown) =>
        app.request(path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      expect((await req('PATCH', `/api/folders/${peerId}`, { name: 'x' })).status).toBe(404);
      expect((await req('DELETE', `/api/folders/${peerId}`)).status).toBe(404);
      expect((await req('DELETE', `/api/folders/${ownId}`)).status).toBe(204);
    });
  });

  it('two changes to one document through two authorizations are both in the events API', async () => {
    await seedPeople();
    const key = await seedKey(OWNER, 'padd', ALL);
    const grant = await seedGrant(OWNER, 'Connector', ['read', 'write', 'share']);
    await withCredentialApp(async (app) => {
      const res = await ok(app.request('/api/upload', { method: 'POST', headers: asUser(OWNER), body: form('Doc') }));
      const { documentId } = (await res.json()) as UploadResponse;
      await json(app, bearer(key.token), 'PATCH', `/api/documents/${documentId}`, { visibility: 'private' });
      await json(app, bearer(grant), 'POST', `/api/documents/${documentId}/collaborators`, { userId: PEER, role: 'editor' });

      const events = await primerEvents(app, asUser(OWNER), documentId);
      expect(events.map((e) => [e.type, e.authorId, e.via?.kind, e.via?.label])).toEqual([
        ['document-created', OWNER, 'session', null],
        ['visibility-changed', OWNER, 'api_key', 'padd'],
        ['collaborator-added', OWNER, 'oauth_grant', 'Connector'],
      ]);
      expect(events[1].via?.authId).toBe(key.id);
      expect(events[2].payload).toEqual({
        person: { id: PEER, email: 'prov-peer@x.test', name: 'Peer' },
        role: 'editor',
      });
    });
  });

  it('each record reads from the event alone, and only the actor and the owner read it', async () => {
    await seedPeople();
    const ACTOR = 'prov-actor';
    const COMMENTER = 'prov-commenter';
    await seedUserRows({ database: db, rows: [
      { id: ACTOR, email: 'prov-actor@x.test', displayName: 'Actor' },
      { id: COMMENTER, email: 'prov-commenter@x.test', displayName: 'Commenter' },
    ] });
    await withCredentialApp(async (app) => {
      const owner = asUserJson(OWNER);
      const res = await ok(app.request('/api/upload', { method: 'POST', headers: noJson(owner), body: form('Plan') }));
      const { documentId: d, versionId } = (await res.json()) as UploadResponse;
      await json(app, owner, 'PATCH', `/api/documents/${d}`, { visibility: 'private' });
      await json(app, owner, 'POST', `/api/documents/${d}/collaborators`, { userId: COMMENTER, role: 'commenter' });
      await json(app, owner, 'POST', `/api/documents/${d}/collaborators`, { userId: ACTOR, role: 'editor' });
      // An editor, not the owner, makes changes too.
      const actor = asUserJson(ACTOR);
      await json(app, actor, 'PATCH', `/api/documents/${d}`, { title: 'Plan v2', description: 'Why' });
      await json(app, actor, 'PATCH', `/api/versions/${versionId}`, { versionNote: 'first cut' });
      await json(app, owner, 'POST', `/api/documents/${d}/collaborators`, { userId: PEER, role: 'commenter' });
      await json(app, owner, 'PATCH', `/api/documents/${d}/collaborators/${PEER}`, { role: 'responder' });
      // The peer's row changes afterwards: the record keeps what was true then.
      await setUserProfile({ database: db, userId: PEER, email: 'renamed@x.test', displayName: 'Renamed' });
      await json(app, owner, 'DELETE', `/api/documents/${d}/collaborators/${PEER}`);
      await json(app, owner, 'POST', `/api/documents/${d}/external-share`, {});
      const added = await json(app, owner, 'POST', `/api/documents/${d}/external-share/recipients`, { email: 'guest@outside.test' });
      const recipientId = ((await added.json()) as { recipient: { id: string } }).recipient.id;
      await json(app, owner, 'DELETE', `/api/documents/${d}/external-share/recipients/${recipientId}`);
      await json(app, owner, 'POST', `/api/documents/${d}/external-share/publish`, { versionId });

      const peerThen = { id: PEER, email: 'prov-peer@x.test', name: 'Peer' };
      const payloads = (await primerEvents(app, owner, d)).map((e) => [e.type, e.authorId, e.payload]);
      expect(payloads).toEqual([
        ['document-created', OWNER, { title: 'Plan', visibility: 'org' }],
        ['visibility-changed', OWNER, { from: 'org', to: 'private' }],
        ['collaborator-added', OWNER, { person: { id: COMMENTER, email: 'prov-commenter@x.test', name: 'Commenter' }, role: 'commenter' }],
        ['collaborator-added', OWNER, { person: { id: ACTOR, email: 'prov-actor@x.test', name: 'Actor' }, role: 'editor' }],
        ['document-updated', ACTOR, { title: { from: 'Plan', to: 'Plan v2' }, description: { from: null, to: 'Why' } }],
        ['version-note-updated', ACTOR, { versionNumber: 1, note: 'first cut' }],
        ['collaborator-added', OWNER, { person: peerThen, role: 'commenter' }],
        ['collaborator-role-changed', OWNER, { person: peerThen, from: 'commenter', to: 'responder' }],
        ['collaborator-removed', OWNER, { person: { id: PEER, email: 'renamed@x.test', name: 'Renamed' }, role: 'responder' }],
        ['external-share-created', OWNER, { shareId: expect.any(String) }],
        ['external-recipient-added', OWNER, { shareId: expect.any(String), recipientId, email: 'guest@outside.test' }],
        ['external-recipient-removed', OWNER, { shareId: expect.any(String), recipientId, email: 'guest@outside.test' }],
        ['external-share-published', OWNER, { shareId: expect.any(String), versionNumber: 1 }],
      ]);

      // The actor reads only its own records: not who was given access. A
      // commenter reads none of them.
      expect((await primerEvents(app, actor, d)).map((e) => e.type)).toEqual(['document-updated', 'version-note-updated']);
      expect(await primerEvents(app, asUser(COMMENTER), d)).toEqual([]);
    });
  });

  it('thread writes record facts, never comment bodies, and a write that changes nothing records nothing', async () => {
    await seedPeople();
    await withCredentialApp(async (app) => {
      const owner = asUserJson(OWNER);
      const res = await ok(app.request('/api/upload', { method: 'POST', headers: noJson(owner), body: form('Doc') }));
      const { documentId: d, versionId } = (await res.json()) as UploadResponse;
      const created = await json(app, owner, 'POST', `/api/versions/${versionId}/threads`, { anchor: ANCHOR, body: 'secret opening' });
      const { id: threadId, commentId } = (await created.json()) as { id: string; commentId: string };
      const replied = await json(app, owner, 'POST', `/api/threads/${threadId}/comments`, { body: 'secret reply' });
      const replyId = ((await replied.json()) as { comment: { id: string } }).comment.id;
      for (let i = 0; i < 2; i++) await json(app, owner, 'POST', `/api/threads/${threadId}/resolve`);
      for (let i = 0; i < 2; i++) await json(app, owner, 'POST', `/api/threads/${threadId}/reopen`);
      for (let i = 0; i < 2; i++) await json(app, owner, 'PATCH', `/api/versions/${versionId}`, { versionNote: 'same' });
      await Promise.all([1, 2].map(() => app.request(`/api/comments/${replyId}`, { method: 'DELETE', headers: owner })));
      await Promise.all([1, 2].map(() => app.request(`/api/documents/${d}`, { method: 'DELETE', headers: owner })));
      await json(app, owner, 'POST', `/api/documents/${d}/restore`);

      const events = await primerEvents(app, owner, d);
      expect(JSON.stringify(events)).not.toContain('secret');
      expect(events.map((e) => [e.type, e.payload])).toEqual([
        ['document-created', { title: 'Doc', visibility: 'org' }],
        ['thread-created', { threadId, commentId, anchor: 'text-range' }],
        ['comment-created', { threadId, commentId: replyId }],
        ['thread-resolved', { threadId }],
        ['thread-reopened', { threadId }],
        ['version-note-updated', { versionNumber: 1, note: 'same' }],
        ['comment-deleted', { threadId, commentId: replyId }],
        ['document-deleted', { title: 'Doc' }],
        ['document-restored', { title: 'Doc' }],
      ]);
      expect(events.find((e) => e.type === 'thread-created')?.versionId).toBe(versionId);
    });
  });
});
