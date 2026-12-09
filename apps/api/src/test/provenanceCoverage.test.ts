import { describe, it, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { LEGACY_FULL_ACCESS, type Provenance, type UploadResponse } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import { ROUTE_SCOPES } from '../auth/scopes.ts';
import { TOOL_NAMES, TOOL_SCOPES } from '../mcp/tools.ts';
import { bearer, seedKey, withCredentialApp, type App } from './credentials.ts';

/**
 * B3: every write route and MCP write tool records which authorization made
 * it. COVERED drives each one through an API key and returns the provenance
 * column it wrote; EXEMPT names the writes with no authored history, and why.
 * A new write route or tool in neither map fails the test.
 */

const ANCHOR = { type: 'text-range', selectorText: 't', prefix: '', suffix: '', containerPath: 'body' };
const PEER = 'prov-peer';
const PEER2 = 'prov-peer-2';

interface State {
  documentId: string;
  versionId: string;
  threadId: string;
  commentId: string;
}

interface Step {
  /** Writes through `headers`; returns the provenance column it set. */
  run: (app: App, headers: Record<string, string>, s: State) => Promise<unknown>;
}

/** The provenance of the newest matching row. */
async function latest(query: ReturnType<typeof sql>): Promise<unknown> {
  const rows = (await db.execute(query)) as unknown as { via: unknown }[];
  expect(rows.length).toBeGreaterThan(0);
  return rows[0].via;
}

async function one(query: ReturnType<typeof sql>): Promise<unknown> {
  const rows = (await db.execute(query)) as unknown as { via: unknown }[];
  expect(rows).toHaveLength(1);
  return rows[0].via;
}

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

// Ordered: later steps use the state earlier ones leave.
const COVERED: Record<string, Step> = {
  'POST /api/upload': {
    run: async (app, h, s) => {
      const res = await ok(app.request('/api/upload', { method: 'POST', headers: noJson(h), body: form('Doc') }));
      s.documentId = ((await res.json()) as UploadResponse).documentId;
      return one(sql`SELECT created_via AS via FROM documents WHERE id = ${s.documentId}`);
    },
  },
  'POST /api/documents/:docId/versions': {
    run: async (app, h, s) => {
      await ok(app.request(`/api/documents/${s.documentId}/versions`, { method: 'POST', headers: noJson(h), body: form() }));
      const [row] = (await db.execute(
        sql`SELECT id, created_via AS via FROM versions WHERE document_id = ${s.documentId} ORDER BY version_number DESC LIMIT 1`,
      )) as unknown as { id: string; via: unknown }[];
      s.versionId = row.id;
      return row.via;
    },
  },
  'PATCH /api/documents/:docId': {
    run: async (app, h, s) => {
      await json(app, h, 'PATCH', `/api/documents/${s.documentId}`, { title: 'Renamed' });
      return one(sql`SELECT updated_via AS via FROM documents WHERE id = ${s.documentId}`);
    },
  },
  'POST /api/versions/:versionId/threads': {
    run: async (app, h, s) => {
      const res = await json(app, h, 'POST', `/api/versions/${s.versionId}/threads`, { anchor: ANCHOR, body: 'opening' });
      s.threadId = ((await res.json()) as { id: string }).id;
      return one(sql`SELECT via FROM comments WHERE thread_id = ${s.threadId}`);
    },
  },
  'POST /api/threads/:threadId/comments': {
    run: async (app, h, s) => {
      const res = await json(app, h, 'POST', `/api/threads/${s.threadId}/comments`, { body: 'reply' });
      s.commentId = ((await res.json()) as { comment: { id: string } }).comment.id;
      return one(sql`SELECT via FROM comments WHERE id = ${s.commentId}`);
    },
  },
  'POST /api/threads/:threadId/resolve': {
    run: async (app, h, s) => {
      await json(app, h, 'POST', `/api/threads/${s.threadId}/resolve`);
      return one(sql`SELECT resolved_via AS via FROM threads WHERE id = ${s.threadId}`);
    },
  },
  'POST /api/documents/:documentId/status': {
    run: async (app, h, s) => {
      await json(app, h, 'POST', `/api/documents/${s.documentId}/status`, { state: 'working' });
      return latest(sql`SELECT via FROM events WHERE document_id = ${s.documentId} AND namespace = 'primer'
                        AND type = 'status' ORDER BY id DESC LIMIT 1`);
    },
  },
  'PATCH /api/comments/:commentId': {
    run: async (app, h, s) => {
      await json(app, h, 'PATCH', `/api/comments/${s.commentId}`, { body: 'edited' });
      return one(sql`SELECT updated_via AS via FROM comments WHERE id = ${s.commentId}`);
    },
  },
  'DELETE /api/comments/:commentId': {
    run: async (app, h, s) => {
      await db.execute(sql`UPDATE comments SET updated_via = NULL WHERE id = ${s.commentId}`);
      await json(app, h, 'DELETE', `/api/comments/${s.commentId}`);
      return one(sql`SELECT updated_via AS via FROM comments WHERE id = ${s.commentId}`);
    },
  },
  'POST /api/comments/:commentId/restore': {
    run: async (app, h, s) => {
      await db.execute(sql`UPDATE comments SET updated_via = NULL WHERE id = ${s.commentId}`);
      await json(app, h, 'POST', `/api/comments/${s.commentId}/restore`);
      return one(sql`SELECT updated_via AS via FROM comments WHERE id = ${s.commentId}`);
    },
  },
  'POST /api/documents/:documentId/events': {
    run: async (app, h, s) => {
      await json(app, h, 'POST', `/api/documents/${s.documentId}/events`, {
        events: [{ namespace: 'padd', type: 'rest', payload: {}, audience: 'artifact' }],
      });
      return one(sql`SELECT via FROM events WHERE document_id = ${s.documentId} AND type = 'rest'`);
    },
  },
  'POST /api/documents/:docId/collaborators': {
    run: async (app, h, s) => {
      await json(app, h, 'POST', `/api/documents/${s.documentId}/collaborators`, { userId: PEER, role: 'responder' });
      return one(sql`SELECT granted_via AS via FROM document_collaborators WHERE document_id = ${s.documentId}`);
    },
  },
  'POST /api/documents/:docId/external-share': {
    run: async (app, h, s) => {
      await json(app, h, 'POST', `/api/documents/${s.documentId}/external-share`, {});
      return one(sql`SELECT created_via AS via FROM external_shares WHERE document_id = ${s.documentId}`);
    },
  },
  'DELETE /api/documents/:docId': {
    run: async (app, h, s) => {
      await json(app, h, 'DELETE', `/api/documents/${s.documentId}`);
      return one(sql`SELECT deleted_via AS via FROM documents WHERE id = ${s.documentId}`);
    },
  },
  'POST /api/documents/:docId/restore': {
    run: async (app, h, s) => {
      await db.execute(sql`UPDATE documents SET deleted_via = NULL WHERE id = ${s.documentId}`);
      await json(app, h, 'POST', `/api/documents/${s.documentId}/restore`);
      return one(sql`SELECT deleted_via AS via FROM documents WHERE id = ${s.documentId}`);
    },
  },
  'POST /api/documents/:docId/records': {
    run: async (app, h, s) => {
      // Records live beside a live document; with no y/hub here the change signal fails quietly after the write.
      await db.execute(sql`UPDATE documents SET mode = 'live' WHERE id = ${s.documentId}`);
      await json(app, h, 'POST', `/api/documents/${s.documentId}/records`, {
        ops: [{ verb: 'set', collection: 'tasks', recordId: 'rest', data: { n: 1 } }],
      });
      const via = await one(sql`SELECT updated_via AS via FROM doc_records WHERE document_id = ${s.documentId} AND record_id = 'rest'`);
      await db.execute(sql`UPDATE documents SET mode = 'immutable' WHERE id = ${s.documentId}`);
      return via;
    },
  },
  'tool:primer_write_records': {
    run: async (app, h, s) => {
      await db.execute(sql`UPDATE documents SET mode = 'live' WHERE id = ${s.documentId}`);
      await mcpCall(app, h, 'primer_write_records', {
        documentId: s.documentId,
        ops: [{ verb: 'set', collection: 'tasks', recordId: 'tool', data: { n: 2 } }],
      });
      const via = await one(sql`SELECT updated_via AS via FROM doc_records WHERE document_id = ${s.documentId} AND record_id = 'tool'`);
      await db.execute(sql`UPDATE documents SET mode = 'immutable' WHERE id = ${s.documentId}`);
      return via;
    },
  },
  'tool:primer_create_document': {
    run: async (app, h) => {
      const { documentId } = await mcpCall(app, h, 'primer_create_document', { title: 'M', content: '<p>x</p>', format: 'html' });
      return one(sql`SELECT created_via AS via FROM documents WHERE id = ${documentId as string}`);
    },
  },
  'tool:primer_add_version': {
    run: async (app, h, s) => {
      const { versionId } = await mcpCall(app, h, 'primer_add_version', { documentId: s.documentId, content: '<p>y</p>', format: 'html' });
      return one(sql`SELECT created_via AS via FROM versions WHERE id = ${versionId as string}`);
    },
  },
  'tool:primer_set_status': {
    run: async (app, h, s) => {
      await mcpCall(app, h, 'primer_set_status', { document_id: s.documentId, state: 'idle' });
      return latest(sql`SELECT via FROM events WHERE document_id = ${s.documentId} AND namespace = 'primer'
                        AND type = 'status' AND payload->>'state' = 'idle' ORDER BY id DESC LIMIT 1`);
    },
  },
  'tool:primer_reply_to_thread': {
    run: async (app, h, s) => {
      const { comment_id } = await mcpCall(app, h, 'primer_reply_to_thread', { thread_id: s.threadId, body: 'tool reply' });
      return one(sql`SELECT via FROM comments WHERE id = ${comment_id as string}`);
    },
  },
  'tool:primer_resolve_thread': {
    run: async (app, h, s) => {
      await mcpCall(app, h, 'primer_resolve_thread', { thread_id: s.threadId });
      return one(sql`SELECT resolved_via AS via FROM threads WHERE id = ${s.threadId}`);
    },
  },
  'tool:primer_add_collaborator': {
    run: async (app, h, s) => {
      await mcpCall(app, h, 'primer_add_collaborator', { documentId: s.documentId, email: 'prov-peer-2@x.test', role: 'responder' });
      return one(sql`SELECT granted_via AS via FROM document_collaborators
                     WHERE document_id = ${s.documentId} AND user_id = ${PEER2}`);
    },
  },
  'tool:primer_send_events': {
    run: async (app, h, s) => {
      await mcpCall(app, h, 'primer_send_events', {
        documentId: s.documentId,
        events: [{ namespace: 'padd', type: 'tool', payload: {}, audience: 'artifact' }],
      });
      return one(sql`SELECT via FROM events WHERE document_id = ${s.documentId} AND type = 'tool'`);
    },
  },
};

const EXEMPT: Record<string, string> = {
  'PATCH /api/versions/:versionId': 'version note: an owner annotation, not authored history',
  'POST /api/threads/:threadId/reopen': 'clears the resolution (resolved_by and resolved_via), as master clears resolved_by',
  'PATCH /api/documents/:docId/collaborators/:userId':
    'role change keeps the original grant (granted_by and granted_via), as master keeps granted_by',
  'DELETE /api/documents/:docId/collaborators/:userId': 'removes the row',
  'DELETE /api/documents/:docId/external-share': 'external-share action: no provenance column',
  'POST /api/documents/:docId/external-share/recipients': 'external-share action: no provenance column',
  'DELETE /api/documents/:docId/external-share/recipients/:recipientId': 'external-share action: no provenance column',
  'POST /api/documents/:docId/external-share/publish': 'external-share action: no provenance column',
  'POST /api/documents/:docId/external-share/freeze':
    'publishes the frozen copy through publishDocument, which records created_via as POST /api/documents/:docId/versions does (needs y/hub)',
  'DELETE /api/authorizations/:kind/:id': 'credential revocation',
  'DELETE /api/tokens/:id': 'credential revocation',
  'tool:primer_apply_ops': 'live edit: the authorization rides on the y/hub attribution (live/live.test.ts)',
  'tool:primer_undo_run': 'live edit: a y/hub rollback of one run, off unless LIVE_RUN_UNDO',
  'tool:primer_edit_tabs': 'live edit: the authorization rides on the y/hub attribution',
  'tool:primer_set_page_text': 'live edit: the authorization rides on the y/hub attribution',
  'tool:primer_suggest_ops': 'live edit on the suggestion branch: the authorization rides on the y/hub attribution (live/suggest.live.test.ts)',
  'tool:primer_widget_draft': 'needs y/hub to place the block; widgets.updated_via is asserted in widgets/widgets.live.test.ts',
  'tool:primer_widget_publish': 'needs y/hub; widgets.updated_via is asserted in widgets/widgets.live.test.ts',
  'tool:primer_widget_set_label': 'live edit of the label map: the authorization rides on the y/hub attribution',
  'tool:primer_lookup_user': 'read: finds a user by email',
  'tool:primer_list_collaborators': 'read: lists who a document is shared with',
};

function requiredWrites(): string[] {
  const routes = ROUTE_SCOPES.filter((r) => r.method !== 'GET' && r.path !== '/mcp').map((r) => `${r.method} ${r.path}`);
  const tools = TOOL_NAMES.filter((t) => TOOL_SCOPES[t] !== null && TOOL_SCOPES[t] !== 'documents:read').map((t) => `tool:${t}`);
  return [...routes, ...tools].sort();
}

describe('provenance coverage (B3)', () => {
  it('every write route and MCP write tool is covered or exempt', () => {
    expect([...Object.keys(COVERED), ...Object.keys(EXEMPT)].sort()).toEqual(requiredWrites());
  });

  it('each covered write records the key that made it', async () => {
    await db.insert(users).values([
      { id: 'prov-owner', email: 'prov-owner@x.test', displayName: 'Owner' },
      { id: PEER, email: 'prov-peer@x.test', displayName: 'Peer' },
      { id: PEER2, email: 'prov-peer-2@x.test', displayName: 'Peer Two' },
    ]);
    const key = await seedKey('prov-owner', 'padd', LEGACY_FULL_ACCESS);
    const headers = bearer(key.token);
    await withCredentialApp(async (app) => {
      const state = {} as State;
      for (const [name, step] of Object.entries(COVERED)) {
        const via = (await step.run(app, headers, state)) as Provenance | null;
        expect(via, name).toMatchObject({ kind: 'api_key', authId: key.id, label: 'padd' });
      }
      // Primer's own lifecycle events carry the provenance of the write that caused them.
      const lifecycle = (await db.execute(sql`
        SELECT type, via FROM events WHERE namespace = 'primer' AND document_id = ${state.documentId}
      `)) as unknown as { type: string; via: Provenance | null }[];
      expect(new Set(lifecycle.map((e) => e.type))).toEqual(
        new Set(['version.published', 'comment.created', 'thread.resolved', 'thread.updated', 'status']),
      );
      for (const e of lifecycle) expect(e.via, e.type).toMatchObject({ kind: 'api_key', authId: key.id, label: 'padd' });
    });
  });
});
