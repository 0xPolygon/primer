import { insertThread } from '../testing/threads.ts';
import { describe, it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { DEFAULT_CONSENT, FULL_ACCESS, expandBundles, type UploadResponse } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { comments, documents, threads, users, versions } from '../db/schema.ts';
import { bearer, seedGrant, seedKey, withCredentialApp, type App } from './credentials.ts';

/**
 * The spec's cutover: each existing credential type, as migration 0015 leaves
 * it, checked on the operations below against master's outcomes. `master`
 * holds master's outcomes as literals, read from master's code: unscoped keys
 * and OAuth tokens were unrestricted (only sessionOnly routes refused them);
 * scoped keys were limited to ROUTE_SCOPES, with delete, restore, external
 * share, folders and token management NOT_GRANTABLE; uploads ignored
 * `visibility` and created org documents; widening to org was refused to
 * scoped keys in the handler; a comment's author could edit it through any
 * credential. `now` holds the spec's four declared differences (and the
 * self-revocation that difference 1 keeps). This checks the table and those
 * differences on these operations; it does not prove nothing else changed.
 */

type Cred = 'pat' | 'device' | 'padd' | 'claudeTag' | 'oauth';
type Outcome = 'org' | 'private' | 'ok' | 'denied' | 'not_found';
const CREDS: readonly Cred[] = ['pat', 'device', 'padd', 'claudeTag', 'oauth'];

interface Ctx {
  app: App;
  userId: string;
  headers: Record<string, string>;
  /** The key's own id (API keys only). */
  keyId: string | null;
}

interface Row {
  op: string;
  run: (ctx: Ctx) => Promise<Outcome>;
  master: Record<Cred, Outcome>;
  now?: Partial<Record<Cred, Outcome>>;
  declared?: string;
}

function outcome(label: string, res: Response): Outcome {
  if (res.status >= 200 && res.status < 300) return 'ok';
  if (res.status === 403) return 'denied';
  if (res.status === 404) return 'not_found';
  throw new Error(`${label}: unexpected ${res.status}`);
}

async function seedDoc(ownerId: string, visibility: 'org' | 'private'): Promise<{ documentId: string; commentId: string }> {
  const documentId = uuidv7();
  const versionId = uuidv7();
  const threadId = uuidv7();
  const commentId = uuidv7();
  await db.insert(documents).values({ id: documentId, title: 'Doc', uploaderId: ownerId, visibility });
  await db.insert(versions).values({ id: versionId, documentId, versionNumber: 1, storageKey: `k/${versionId}`, sizeBytes: 0 });
  await insertThread({ id: threadId, versionId, anchor: { type: 'text-range', selectorText: 'x' } });
  // Written through the principal's browser session before the cutover (via NULL).
  await db.insert(comments).values({ id: commentId, threadId, authorId: ownerId, body: 'mine' });
  return { documentId, commentId };
}

async function upload(ctx: Ctx, visibility?: 'org'): Promise<Outcome> {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
  fd.append('title', 'Created');
  if (visibility) fd.append('visibility', visibility);
  const { 'content-type': _json, ...headers } = ctx.headers;
  const res = await ctx.app.request('/api/upload', { method: 'POST', headers, body: fd });
  if (res.status === 403) return 'denied';
  expect(res.status).toBe(200);
  const { documentId } = (await res.json()) as UploadResponse;
  const [row] = await db.select({ visibility: documents.visibility }).from(documents).where(eq(documents.id, documentId));
  return row.visibility;
}

const req = (ctx: Ctx, method: string, path: string, body?: unknown) =>
  ctx.app.request(path, { method, headers: ctx.headers, body: body === undefined ? undefined : JSON.stringify(body) });

async function seedLiveDoc(ownerId: string): Promise<string> {
  const { documentId } = await seedDoc(ownerId, 'private');
  await db.update(documents).set({ mode: 'live' }).where(eq(documents.id, documentId));
  return documentId;
}

/**
 * An MCP tool call's outcome. This suite runs against a y/hub that is not
 * there, so a live tool that got past scope and role stops at the hub
 * (`rate_limited`: it did not answer) or at its own validation
 * (`bad_request`, `widget_invalid`): both count as allowed.
 */
async function tool(ctx: Ctx, name: string, args: Record<string, unknown>): Promise<Outcome> {
  vi.stubEnv('YHUB_URL', 'http://127.0.0.1:9');
  vi.stubEnv('PRIMER_INTERNAL_SECRET', 'unused');
  let res: Response;
  let text: string;
  try {
    res = await ctx.app.request('/mcp', {
      method: 'POST',
      headers: { ...ctx.headers, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    text = await res.text();
  } finally {
    vi.unstubAllEnvs();
  }
  if (res.status !== 200) return outcome(name, res);
  const data = text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data: ')).pop()!.slice(6);
  const { result } = JSON.parse(data) as { result: { isError?: boolean; content: { text: string }[] } };
  if (!result.isError) return 'ok';
  const { code } = JSON.parse(result.content[0].text) as { code: string };
  if (code === 'bad_request' || code === 'rate_limited' || code === 'widget_invalid') return 'ok';
  if (code === 'not_found') return 'not_found';
  if (code === 'forbidden' || code === 'insufficient_scope') return 'denied';
  throw new Error(`${name}: unexpected ${code}`);
}

const ROWS: Row[] = [
  {
    op: 'read own document',
    run: async (ctx) => outcome('read', await req(ctx, 'GET', `/api/documents/${(await seedDoc(ctx.userId, 'private')).documentId}`)),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'ok', oauth: 'ok' },
  },
  {
    op: 'create without visibility',
    run: (ctx) => upload(ctx),
    master: { pat: 'org', device: 'org', padd: 'org', claudeTag: 'org', oauth: 'org' },
    now: { pat: 'private', device: 'private', padd: 'private', claudeTag: 'private', oauth: 'private' },
    declared: 'Difference 3 (D10): an authorization creates private documents unless it asks for org',
  },
  {
    op: 'create with visibility=org',
    run: (ctx) => upload(ctx, 'org'),
    // Master ignored `visibility` and created org documents; 0015 gives every
    // create-capable scoped key documents:create_org so that stays true.
    master: { pat: 'org', device: 'org', padd: 'org', claudeTag: 'org', oauth: 'org' },
  },
  {
    op: 'narrow to private',
    run: async (ctx) =>
      outcome('narrow', await req(ctx, 'PATCH', `/api/documents/${(await seedDoc(ctx.userId, 'org')).documentId}`, { visibility: 'private' })),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'ok', oauth: 'ok' },
  },
  {
    op: 'widen to org',
    run: async (ctx) =>
      outcome('widen', await req(ctx, 'PATCH', `/api/documents/${(await seedDoc(ctx.userId, 'private')).documentId}`, { visibility: 'org' })),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'ok' },
  },
  {
    op: 'add a collaborator by email',
    run: async (ctx) => {
      const { documentId } = await seedDoc(ctx.userId, 'private');
      const email = `${ctx.userId}-peer@x.test`;
      await db.insert(users).values({ id: `${ctx.userId}-peer`, email, displayName: 'Peer' });
      const lookup = await req(ctx, 'GET', `/api/users/lookup?email=${encodeURIComponent(email)}`);
      if (lookup.status !== 200) return outcome('lookup', lookup);
      const { id } = (await lookup.json()) as { id: string };
      return outcome('collaborator', await req(ctx, 'POST', `/api/documents/${documentId}/collaborators`, { userId: id, role: 'editor' }));
    },
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'denied', oauth: 'ok' },
  },
  {
    op: "edit the principal's session comment",
    run: async (ctx) =>
      outcome('edit', await req(ctx, 'PATCH', `/api/comments/${(await seedDoc(ctx.userId, 'org')).commentId}`, { body: 'edited' })),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'ok' },
    now: { pat: 'denied', device: 'denied', oauth: 'denied' },
    declared: 'Difference 2 (D8): an authorization edits only comments it wrote',
  },
  {
    op: 'delete',
    run: async (ctx) => outcome('delete', await req(ctx, 'DELETE', `/api/documents/${(await seedDoc(ctx.userId, 'org')).documentId}`)),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'ok' },
    now: { device: 'denied', oauth: 'denied' },
    declared: 'Difference 4: connectors and old device-login keys hold the default bundle, without delete',
  },
  {
    op: 'external share',
    run: async (ctx) =>
      outcome('share', await req(ctx, 'POST', `/api/documents/${(await seedDoc(ctx.userId, 'org')).documentId}/external-share`, {})),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'ok' },
    now: { device: 'denied', oauth: 'denied' },
    declared: 'Difference 4: connectors and old device-login keys hold the default bundle, without share_external',
  },
  // #193's own routes did not exist on master: `master` holds their outcomes
  // on #193 before the identity change, where an OAuth token acted as a
  // per-client agent capped at editor on its person's documents.
  {
    op: 'set working status (#193)',
    run: async (ctx) =>
      outcome('status', await req(ctx, 'POST', `/api/documents/${(await seedDoc(ctx.userId, 'org')).documentId}/status`, { state: 'working' })),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'denied', oauth: 'ok' },
  },
  {
    op: 'resolve a thread the principal started (#193)',
    run: async (ctx) => {
      const { commentId } = await seedDoc(ctx.userId, 'org');
      const [c] = await db.select({ threadId: comments.threadId }).from(comments).where(eq(comments.id, commentId));
      return outcome('resolve', await req(ctx, 'POST', `/api/threads/${c.threadId}/resolve`));
    },
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'denied' },
    now: { oauth: 'ok' },
    declared: "D1: no agent rows, so no rule keeps an authorization from resolving its principal's thread",
  },
  // #194 and #195 (live documents, records, widgets) on the principal's own live document.
  {
    op: 'open a live document (#194)',
    run: async (ctx) => outcome('live', await req(ctx, 'GET', `/api/documents/${await seedLiveDoc(ctx.userId)}/live`)),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'ok', oauth: 'ok' },
  },
  {
    op: 'apply live ops (#194)',
    run: async (ctx) => tool(ctx, 'primer_apply_ops', { documentId: await seedLiveDoc(ctx.userId), ops: [{ op: 'add', position: 'end', blocks: ['x'] }] }),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'ok', oauth: 'ok' },
  },
  {
    op: 'write records (#195)',
    run: async (ctx) =>
      outcome(
        'records',
        await req(ctx, 'POST', `/api/documents/${await seedLiveDoc(ctx.userId)}/records`, {
          ops: [{ verb: 'set', collection: 'tasks', recordId: 'r1', data: { done: false } }],
        }),
      ),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'ok', oauth: 'ok' },
  },
  {
    op: 'draft a widget (#195)',
    run: async (ctx) => tool(ctx, 'primer_widget_draft', { documentId: await seedLiveDoc(ctx.userId), source: 'not a widget' }),
    master: { pat: 'ok', device: 'ok', padd: 'ok', claudeTag: 'ok', oauth: 'ok' },
  },
  {
    op: 'folders',
    run: async (ctx) => outcome('folders', await req(ctx, 'POST', '/api/folders', { name: 'Mine' })),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'ok' },
  },
  {
    op: 'list tokens',
    run: async (ctx) => outcome('list', await req(ctx, 'GET', '/api/tokens')),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'ok' },
    now: { pat: 'denied', device: 'denied', oauth: 'denied' },
    declared: 'Difference 1 (D2): managing keys and grants is session-only',
  },
  {
    // Last: it revokes the credential.
    op: 'DELETE /api/tokens/:self',
    run: async (ctx) => outcome('revoke', await req(ctx, 'DELETE', `/api/tokens/${ctx.keyId ?? uuidv7()}`)),
    master: { pat: 'ok', device: 'ok', padd: 'denied', claudeTag: 'denied', oauth: 'not_found' },
    now: { padd: 'ok', claudeTag: 'ok' },
    declared: 'Difference 1 (D2): self-revocation stays, now for every key; no other credential is reachable',
  },
];

/** Each credential as the 0015 migration leaves it (see db/migrations.upgrade.test.ts). */
async function seedCredential(cred: Cred, userId: string): Promise<{ token: string; keyId: string | null }> {
  switch (cred) {
    case 'pat': {
      // An unscoped key (master stored NULL): 0015 gives it all five bundles.
      const key = await seedKey(userId, 'primer-mcp', FULL_ACCESS);
      return { token: key.token, keyId: key.id };
    }
    case 'device': {
      // A key from the old device login (unscoped, with an expiry): 0015 gives it the default bundle.
      const key = await seedKey(userId, 'device login', expandBundles(DEFAULT_CONSENT));
      return { token: key.token, keyId: key.id };
    }
    case 'padd': {
      const key = await seedKey(userId, 'padd', [
        'documents:read',
        'documents:write',
        'events:write',
        'collaborators:manage',
        'users:read',
        'documents:create_org',
      ]);
      return { token: key.token, keyId: key.id };
    }
    case 'claudeTag': {
      const key = await seedKey(userId, 'Claude Tag', ['documents:read', 'documents:write', 'documents:create_org']);
      return { token: key.token, keyId: key.id };
    }
    case 'oauth':
      // A consent (scope 'primer'): 0015 makes it a grant with the default bundle.
      return { token: await seedGrant(userId, 'Claude', [...DEFAULT_CONSENT]), keyId: null };
  }
}

describe('capabilities at cutover', () => {
  it('each migrated credential matches master on these operations, but for the declared differences', async () => {
    await withCredentialApp(async (app) => {
      const actual: Record<string, Record<Cred, Outcome>> = {};
      for (const cred of CREDS) {
        const userId = `cap-${cred}`;
        await db.insert(users).values({ id: userId, email: `${userId}@x.test`, displayName: cred });
        const { token, keyId } = await seedCredential(cred, userId);
        const ctx: Ctx = { app, userId, headers: bearer(token), keyId };
        for (const row of ROWS) {
          (actual[row.op] ??= {} as Record<Cred, Outcome>)[cred] = await row.run(ctx);
        }
      }
      const expected = Object.fromEntries(ROWS.map((r) => [r.op, { ...r.master, ...r.now }]));
      expect(actual).toEqual(expected);
      // A declared difference is real: each `now` cell differs from master.
      for (const row of ROWS) {
        for (const [cred, value] of Object.entries(row.now ?? {})) {
          expect(value, `${row.op} / ${cred}`).not.toBe(row.master[cred as Cred]);
        }
      }
    });
  });
});
