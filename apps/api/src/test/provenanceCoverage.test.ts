import { describe, it, expect, onTestFinished, vi } from 'vitest';
import {
  expandBundles,
  PRIMER_EVENT_NAMESPACE,
  type EventRowDTO,
  type EventsListResponse,
  type PrimerEventType,
  type ThreadsListResponse,
  type UploadResponse,
} from '@polygonlabs/primer-api-types';
import { eq } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import { ROUTE_SCOPES } from '../auth/scopes.ts';
import { TOOL_NAMES, TOOL_SCOPES } from '../mcp/tools.ts';
import { asUser, asUserJson } from './harness.ts';
import { bearer, seedGrant, seedKey, withCredentialApp, type App } from './credentials.ts';

// A fake y/hub: live documents in memory, recording the attribution of every
// write Primer sends it. Live edits keep their record there, as y/hub
// attributions.
const hub = vi.hoisted(() => ({ docs: new Map<string, unknown>(), writes: [] as { via: unknown }[] }));
vi.mock('../live/hub-client.ts', async (importOriginal) => {
  const Y = await import('@y/y');
  const doc = (id: string) => {
    if (!hub.docs.has(id)) hub.docs.set(id, new Y.Doc());
    return hub.docs.get(id) as InstanceType<typeof Y.Doc>;
  };
  // A branch (the suggestions) is a document of its own here.
  const room = (id: string, branch?: string) => (branch ? `${id}@${branch}` : id);
  return {
    ...(await importOriginal<typeof import('../live/hub-client.ts')>()),
    hubConfigured: () => true,
    getDocState: async (id: string, branch?: string) => Y.encodeStateAsUpdate(doc(room(id, branch))),
    patchDoc: async (id: string, update: Uint8Array, by: { via: unknown }, branch?: string) => {
      hub.writes.push(by);
      Y.applyUpdate(doc(room(id, branch)), update);
    },
    rollbackRun: async (_id: string, _runId: string, by: { via: unknown }) => void hub.writes.push(by),
    deleteDoc: async () => {},
    recheckAccess: async () => {},
  };
});

/**
 * D7: every write a token can make leaves a record of which authorization
 * made it, readable through the API: `via` on the comment, the thread's
 * resolution or the event it wrote, or else a `primer` event. COVERED drives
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
  liveId: string;
  runId: string;
  pageId: string;
  widgetId: string;
}

/** A chart bound to the "sales" records. */
const BAR_CHART = `export default function render({ rows, tokens }) {
  return (
    <svg viewBox="0 0 760 120" role="img" aria-label="Sales">
      <text data-text-id="title" x="12" y="20" fill={tokens.fg}>Sales</text>
      {rows.map((r, i) => <rect key={r.id} data-row={r.id} data-col="n" x="12" y={30 + i * 14} width={Number(r.n) * 10} height="10" fill={tokens.accent1} />)}
    </svg>
  );
}`;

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
async function allPrimerEvents(app: App, headers: Record<string, string>, documentId: string): Promise<EventRowDTO[]> {
  const res = await ok(app.request(`/api/documents/${documentId}/events?namespace=${PRIMER_EVENT_NAMESPACE}`, { headers }));
  return ((await res.json()) as EventsListResponse).events;
}

/** The write record on the document (audience `author`), without the
 *  lifecycle events every reader gets. */
async function primerEvents(app: App, headers: Record<string, string>, documentId: string): Promise<EventRowDTO[]> {
  return (await allPrimerEvents(app, headers, documentId)).filter((e) => e.audience === 'author');
}

/** The `via` of the newest `primer` event of `type` on the document (and
 *  on `versionId`, where the type recurs per version). */
async function recorded(app: App, h: Record<string, string>, documentId: string, type: PrimerEventType, versionId?: string) {
  const rows = (await allPrimerEvents(app, h, documentId)).filter(
    (e) => e.type === type && (versionId === undefined || e.versionId === versionId),
  );
  expect(rows.length, type).toBeGreaterThan(0);
  return [rows[rows.length - 1].via];
}

async function threadsOf(app: App, h: Record<string, string>, versionId: string): Promise<ThreadsListResponse> {
  return (await (await ok(app.request(`/api/versions/${versionId}/threads`, { headers: h }))).json()) as ThreadsListResponse;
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
    return [(await threadsOf(app, h, s.versionId)).threads[0].comments[0].via];
  },
  'POST /api/threads/:threadId/comments': async (app, h, s) => {
    const res = await json(app, h, 'POST', `/api/threads/${s.threadId}/comments`, { body: 'reply' });
    s.commentId = ((await res.json()) as { comment: { id: string } }).comment.id;
    return [(await threadsOf(app, h, s.versionId)).threads[0].comments.find((c) => c.id === s.commentId)?.via];
  },
  'POST /api/threads/:threadId/resolve': async (app, h, s) => {
    await json(app, h, 'POST', `/api/threads/${s.threadId}/resolve`);
    return [(await threadsOf(app, h, s.versionId)).threads[0].resolvedVia];
  },
  'POST /api/threads/:threadId/reopen': async (app, h, s) => {
    await json(app, h, 'POST', `/api/threads/${s.threadId}/reopen`);
    return recorded(app, h, s.documentId, 'thread-reopened');
  },
  'POST /api/documents/:documentId/status': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.documentId}/status`, { state: 'working' });
    return recorded(app, h, s.documentId, 'status');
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
  'tool:primer_set_status': async (app, h, s) => {
    await mcpCall(app, h, 'primer_set_status', { document_id: s.documentId, state: 'idle' });
    return recorded(app, h, s.documentId, 'status');
  },
  'tool:primer_reply_to_thread': async (app, h, s) => {
    const { comment_id } = await mcpCall(app, h, 'primer_reply_to_thread', { thread_id: s.threadId, body: 'tool reply' });
    return [(await threadsOf(app, h, s.versionId)).threads[0].comments.find((c) => c.id === comment_id)?.via];
  },
  'tool:primer_resolve_thread': async (app, h, s) => {
    await mcpCall(app, h, 'primer_resolve_thread', { thread_id: s.threadId });
    return [(await threadsOf(app, h, s.versionId)).threads[0].resolvedVia];
  },
  'tool:primer_add_collaborator': async (app, h, s) => {
    await mcpCall(app, h, 'primer_add_collaborator', { documentId: s.documentId, email: 'prov-peer@x.test', role: 'responder' });
    return recorded(app, h, s.documentId, 'collaborator-added');
  },
  'tool:primer_send_events': async (app, h, s) => {
    const { events } = (await mcpCall(app, h, 'primer_send_events', {
      documentId: s.documentId,
      events: [{ namespace: 'padd', type: 'tool', payload: {}, audience: 'artifact' }],
    })) as unknown as { events: EventRowDTO[] };
    const listed = await ok(app.request(`/api/documents/${s.documentId}/events?namespace=padd&type=tool`, { headers: h }));
    return [((await listed.json()) as EventsListResponse).events.find((e) => e.id === events[0].id)?.via];
  },
  // Live documents: an agent's edit and its undo keep their record in y/hub.
  'tool:primer_apply_ops': async (app, h, s) => {
    const fd = new FormData();
    fd.append('file', new Blob(['# Live\n\nfirst'], { type: 'text/markdown' }), 'live.md');
    fd.append('title', 'Live');
    fd.append('mode', 'live');
    const res = await ok(app.request('/api/upload', { method: 'POST', headers: noJson(h), body: fd }));
    s.liveId = ((await res.json()) as UploadResponse).documentId;
    ({ runId: s.runId } = (await mcpCall(app, h, 'primer_apply_ops', {
      documentId: s.liveId,
      ops: [{ op: 'add', position: 'end', blocks: ['agent text'] }],
    })) as { runId: string });
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_undo_run': async (app, h, s) => {
    await mcpCall(app, h, 'primer_undo_run', { documentId: s.liveId, runId: s.runId });
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_edit_tabs': async (app, h, s) => {
    await mcpCall(app, h, 'primer_edit_tabs', { documentId: s.liveId, ops: [{ op: 'add', title: 'Notes' }] });
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_suggest_ops': async (app, h, s) => {
    await mcpCall(app, h, 'primer_suggest_ops', { documentId: s.liveId, ops: [{ op: 'add', position: 'end', blocks: ['proposal'] }] });
    return [hub.writes.at(-1)?.via];
  },
  'POST /api/documents/:docId/records': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.liveId}/records`, {
      ops: [{ verb: 'set', collection: 'sales', recordId: 'rest', data: { n: 1 } }],
    });
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_write_records': async (app, h, s) => {
    await mcpCall(app, h, 'primer_write_records', {
      documentId: s.liveId,
      ops: [{ verb: 'set', collection: 'sales', recordId: 'tool', data: { n: 2 } }],
    });
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_widget_draft': async (app, h, s) => {
    const draft = await mcpCall(app, h, 'primer_widget_draft', { documentId: s.liveId, source: BAR_CHART, collection: 'sales' });
    s.widgetId = draft.widgetId as string;
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_widget_publish': async (app, h, s) => {
    const { previewHash } = await mcpCall(app, h, 'primer_widget_draft', { documentId: s.liveId, source: BAR_CHART, collection: 'sales', widgetId: s.widgetId });
    const before = hub.writes.length;
    await mcpCall(app, h, 'primer_widget_publish', { widgetId: s.widgetId, previewHash });
    expect(hub.writes.length).toBeGreaterThan(before);
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_widget_set_label': async (app, h, s) => {
    await mcpCall(app, h, 'primer_widget_set_label', { widgetId: s.widgetId, textId: 'title', text: 'Units' });
    return [hub.writes.at(-1)?.via];
  },
  'tool:primer_set_page_text': async (app, h, s) => {
    const fd = new FormData();
    fd.append('file', new Blob(['<!doctype html><html><body><h1>Report</h1></body></html>'], { type: 'text/html' }), 'page.html');
    fd.append('title', 'Page');
    fd.append('mode', 'live');
    const res = await ok(app.request('/api/upload', { method: 'POST', headers: noJson(h), body: fd }));
    s.pageId = ((await res.json()) as UploadResponse).documentId;
    const { pids } = (await mcpCall(app, h, 'primer_get_page_text', { documentId: s.pageId })) as { pids: { pid: string }[] };
    await mcpCall(app, h, 'primer_set_page_text', { documentId: s.pageId, texts: { [pids[0].pid]: 'Yearly report' } });
    return [hub.writes.at(-1)?.via];
  },
  'POST /api/documents/:docId/external-share/freeze': async (app, h, s) => {
    await json(app, h, 'POST', `/api/documents/${s.liveId}/external-share`, {});
    const res = await json(app, h, 'POST', `/api/documents/${s.liveId}/external-share/freeze`, {});
    const { versionId } = (await res.json()) as { versionId: string };
    return [
      ...(await recorded(app, h, s.liveId, 'version-added', versionId)),
      ...(await recorded(app, h, s.liveId, 'external-share-published', versionId)),
    ];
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

/** MCP tools that only read, like the GET routes they mirror (a user lookup,
 *  and the collaborator list behind `GET /api/documents/:docId/collaborators`). */
const READ_TOOLS = ['primer_lookup_user', 'primer_list_collaborators'];

function requiredWrites(): string[] {
  const routes = ROUTE_SCOPES.filter((r) => r.method !== 'GET' && r.path !== '/mcp').map((r) => `${r.method} ${r.path}`);
  const tools = TOOL_NAMES.filter((t) => TOOL_SCOPES[t] !== null && TOOL_SCOPES[t] !== 'documents:read' && !READ_TOOLS.includes(t)).map(
    (t) => `tool:${t}`,
  );
  return [...routes, ...tools].sort();
}

async function seedPeople(): Promise<void> {
  await db.insert(users).values([
    { id: OWNER, email: 'prov-owner@x.test', displayName: 'Owner' },
    { id: PEER, email: 'prov-peer@x.test', displayName: 'Peer' },
  ]);
}

describe('write record coverage (D7)', () => {
  it('every write a token can call is covered', () => {
    expect([...Object.keys(COVERED), ...SELF, ...PERSONAL].sort()).toEqual(requiredWrites());
  });

  it('each covered write is recoverable through the API with the key that made it', async () => {
    // Run undo is off by default; the tool is offered only with it on.
    process.env.LIVE_RUN_UNDO = '1';
    onTestFinished(() => void delete process.env.LIVE_RUN_UNDO);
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
      // Primer's lifecycle events carry the record of the write that caused them.
      const lifecycle = (await allPrimerEvents(app, headers, state.documentId)).filter((e) => e.audience === 'readers');
      expect(new Set(lifecycle.map((e) => e.type))).toEqual(
        new Set(['version.published', 'comment.created', 'thread.resolved', 'thread.updated', 'status']),
      );
      for (const e of lifecycle) expect(e.via, e.type).toEqual({ kind: 'api_key', authId: key.id, label: 'padd', agent: null });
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
    await db.insert(users).values([
      { id: ACTOR, email: 'prov-actor@x.test', displayName: 'Actor' },
      { id: COMMENTER, email: 'prov-commenter@x.test', displayName: 'Commenter' },
    ]);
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
      await db.update(users).set({ email: 'renamed@x.test', displayName: 'Renamed' }).where(eq(users.id, PEER));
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
});
