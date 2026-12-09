import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { Transform } from '@tiptap/pm/transform';
import { blocksToYDoc, docDiffToDelta } from '@blocknote/core/y';
import * as Y from '@y/y';
import { createApp } from '../app.ts';
import { db } from '../db/client.ts';
import { documentSearchText, documents, externalShares } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { CSRF_HEADERS } from '../test/harness.ts';
import { docToPm, LIVE_FRAGMENT, serverEditor } from './editor.ts';
import { editLive } from './service.ts';
import { v7 as uuidv7 } from 'uuid';
import { generateShareToken } from '../external/tokens.ts';
import { composeResolvers } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { createClient } from '../auth/oauth/clients.ts';
import { generateAccessToken } from '../auth/oauth/tokens.ts';
import { oauthAccessTokens } from '../db/schema.ts';
import { grantProvenance } from '../lib/provenance.ts';
import { bearer, seedGrant, seedKey, withCredentialApp } from '../test/credentials.ts';

// A fake y/hub: one in-memory Y.Doc per document, recording every patch.
const hub = vi.hoisted(() => ({
  docs: new Map<string, unknown>(),
  patches: [] as { documentId: string; by: { source: string; actorId: string; runId?: string } }[],
  afterGet: null as null | (() => void),
}));
vi.mock('./hub-client.ts', async () => {
  const Y = await import('@y/y');
  return {
    hubRoom: (id: string) => `primer/${id}`,
    getDocState: async (id: string) => {
      const state = Y.encodeStateAsUpdate(hub.docs.get(id) as never);
      hub.afterGet?.();
      return state;
    },
    patchDoc: async (documentId: string, update: Uint8Array, by: never) => {
      hub.patches.push({ documentId, by });
      Y.applyUpdate(hub.docs.get(documentId) as never, update);
    },
    rollbackRun: async () => {},
    deleteDoc: async () => {},
    recheckAccess: async () => {},
    hubConfigured: () => true,
  };
});

// The owner acting through an OAuth grant without `decide`: an agent's edit.
const owner = {
  id: 'mock-user-1',
  email: 'mock@example.com',
  displayName: 'Mock',
  via: grantProvenance('mock-user-1', { id: uuidv7(), label: 'AidenHQ', scopes: ['documents:write'] }),
};

const block = (id: string, text: string) => ({ id, type: 'paragraph', content: text }) as never;

async function liveDoc(blocks: unknown[]): Promise<{ id: string; ydoc: Y.Doc }> {
  const id = uuidv7();
  await db.insert(documents).values({ id, title: 'Live doc', uploaderId: 'mock-user-1', mode: 'live' });
  const ydoc = blocksToYDoc(serverEditor(), blocks as never);
  hub.docs.set(id, ydoc);
  return { id, ydoc };
}

/** A person typing at the end of a block, as the editor's sync would send it. */
function humanTypes(ydoc: Y.Doc, blockId: string, text: string): void {
  const before = docToPm(ydoc);
  let end = -1;
  before.descendants((n, pos) => {
    if (n.type.name === 'blockContainer' && n.attrs.id === blockId) end = pos + 1 + n.firstChild!.nodeSize - 1;
    return true;
  });
  const tr = new Transform(before).insert(end, serverEditor().pmSchema.text(text));
  ydoc.get(LIVE_FRAGMENT).applyDelta(docDiffToDelta(before, tr.doc) as never);
}

const texts = (ydoc: Y.Doc): string[] => {
  const out: string[] = [];
  docToPm(ydoc).descendants((n) => {
    if (n.type.name === 'blockContainer') out.push(n.firstChild!.textContent);
    return true;
  });
  return out;
};

beforeEach(() => {
  hub.docs.clear();
  hub.patches.length = 0;
  hub.afterGet = null;
});
afterEach(() => {
  delete process.env.LIVE_MAX_DOC_BYTES;
});

describe('live documents: agent edits, limits and sharing', () => {
  it('an agent inserts a block while a human types in another block, and both survive', async () => {
    const { id, ydoc } = await liveDoc([block('a', 'first'), block('b', 'second')]);
    // The person types after the agent's call fetched the document and before its patch lands.
    hub.afterGet = () => {
      hub.afterGet = null;
      humanTypes(ydoc, 'b', ' (typed by a person)');
    };
    const out = await editLive(id, owner, [{ op: 'add', at: 'a', position: 'after', blocks: ['Agent **paragraph**'] }]);
    expect(out.ok).toBe(true);
    expect(texts(ydoc)).toEqual(['first', 'Agent paragraph', 'second (typed by a person)']);
    // The patch is attributed to the agent run, and the new text is searchable.
    expect(hub.patches).toHaveLength(1);
    expect(hub.patches[0]!.by).toMatchObject({ source: 'ai', actorId: 'mock-user-1', runId: expect.any(String) });
    const [indexed] = await db.select().from(documentSearchText).where(eq(documentSearchText.documentId, id));
    expect(indexed!.body).toContain('Agent paragraph');
  });

  it('a document over the byte cap is refused with 429 and no PATCH', async () => {
    const { id } = await liveDoc([block('a', 'x'.repeat(500))]);
    process.env.LIVE_MAX_DOC_BYTES = '100';
    const out = await editLive(id, owner, [{ op: 'delete', target: 'a' }]);
    expect(out).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(hub.patches).toHaveLength(0);
  });

  it('an edit that would take the document over the byte cap is refused, with no PATCH', async () => {
    const { id, ydoc } = await liveDoc([block('a', 'x')]);
    process.env.LIVE_MAX_DOC_BYTES = String(Y.encodeStateAsUpdate(ydoc).byteLength + 200);
    const out = await editLive(id, owner, [{ op: 'add', position: 'end', blocks: ['y'.repeat(1000)] }]);
    expect(out).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(hub.patches).toHaveLength(0);
  });

  it('sharing a live document stores an immutable version matching the live text at share time', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-live-test-'));
    const storage = new FilesystemStorage(root);
    const app = createApp({ storage, notifier: new NoopNotifier() });
    const { id, ydoc } = await liveDoc([block('a', 'Hello live world')]);
    await db.insert(externalShares).values({ id: uuidv7(), documentId: id, shareToken: generateShareToken(), createdBy: 'mock-user-1' });
    humanTypes(ydoc, 'a', ' and then some');

    const res = await app.request(`/api/documents/${id}/external-share/freeze`, { method: 'POST', headers: CSRF_HEADERS });
    expect(res.status).toBe(200);
    const { versionId, versionNumber } = (await res.json()) as { versionId: string; versionNumber: number };
    expect(versionNumber).toBe(1);

    const stored = await app.request(`/api/versions/${versionId}/content`, { headers: CSRF_HEADERS });
    const html = await stored.text();
    expect(html).toContain('Hello live world and then some');
    const [share] = await db.select().from(externalShares).where(eq(externalShares.documentId, id));
    expect(share!.publishedVersionId).toBe(versionId);
  });

  it('primer_apply_ops takes an anchored add and an edge add through the MCP tool schema', async () => {
    const app = createApp({
      storage: new FilesystemStorage(await mkdtemp(join(tmpdir(), 'primer-live-mcp-'))),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeOAuthBearerResolver()),
      authBaseUrl: 'http://localhost:5173',
    });
    const client = await createClient({ clientName: 'test', redirectUris: ['https://claude.ai/api/mcp/auth_callback'], grantTypes: ['authorization_code'] });
    const { token, tokenHash } = generateAccessToken();
    await db.insert(oauthAccessTokens).values({ id: uuidv7(), tokenHash, userId: 'mock-user-1', clientId: client.clientId, scopes: ['primer'], expiresAt: new Date(Date.now() + 3600_000) });
    const { id, ydoc } = await liveDoc([block('a', 'first')]);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'primer_apply_ops',
          arguments: {
            documentId: id,
            ops: [
              { op: 'add', at: 'a', position: 'after', blocks: ['second'] },
              { op: 'add', position: 'end', blocks: ['last'] },
            ],
          },
        },
      }),
    });
    const body = await res.text();
    expect(body).not.toContain('"isError":true');
    expect(body).toContain('runId');
    expect(texts(ydoc)).toEqual(['first', 'second', 'last']);
  });

  it('primer_apply_ops records the authorization and agent an edit came through', async () => {
    const applyOps = (headers: Record<string, string>, documentId: string) =>
      withCredentialApp(async (app) =>
        app.request('/mcp', {
          method: 'POST',
          headers: { ...headers, accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'primer_apply_ops', arguments: { documentId, ops: [{ op: 'add', position: 'end', blocks: ['x'] }] } },
          }),
        }),
      );

    // Through an OAuth grant, named by the Primer-Agent header: the agent's edit.
    const { id: viaGrant } = await liveDoc([block('a', 'first')]);
    const token = await seedGrant('mock-user-1', 'AidenHQ', ['read', 'write']);
    const res = await applyOps(bearer(token, { 'primer-agent': 'researcher; label="Researcher"' }), viaGrant);
    expect(await res.text()).not.toContain('"isError":true');
    const [grant] = (await db.execute(sql`SELECT id FROM oauth_consents WHERE label = 'AidenHQ' ORDER BY created_at DESC LIMIT 1`)) as unknown as { id: string }[];
    expect(hub.patches.at(-1)!.by).toMatchObject({
      source: 'ai',
      actorId: 'mock-user-1',
      auth: grant!.id,
      label: 'Researcher (via Mock User, AidenHQ)',
    });

    // Through a key holding `decide`: the person's own act.
    const { id: viaKey } = await liveDoc([block('a', 'first')]);
    const key = await seedKey('mock-user-1', 'My laptop', ['documents:read', 'documents:write', 'decide']);
    expect(await (await applyOps(bearer(key.token), viaKey)).text()).not.toContain('"isError":true');
    expect(hub.patches.at(-1)!.by).toMatchObject({ source: 'human', actorId: 'mock-user-1', auth: key.id, label: 'Mock User via My laptop' });
  });
});
