import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { v7 as uuidv7 } from 'uuid';
import WS from 'ws';
import * as Y from '@y/y';
import { WebsocketProvider } from '@y/websocket';
import { eq } from 'drizzle-orm';
import { createApp } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { makeOAuthBearerResolver } from '../auth/oauth/bearer.ts';
import { recheckAccess } from '../auth/revocation.ts';
import { mockResolver, MOCK_USER_COOKIE } from '../auth/resolver.ts';
import { db } from '../db/client.ts';
import { documentCollaborators, documents, liveConnections, oauthGrants, users } from '../db/schema.ts';
import { seedGrant, seedKey } from '../test/credentials.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { getDocState, hubRoom, listUpdatedDocs, patchDoc, rollbackRun } from './hub-client.ts';

// Against a real y/hub (see vitest.live.config.ts). y/hub asks this Primer,
// served on LIVE_TEST_PRIMER_PORT, about every socket.

const OWNER = 'mock-user-1';
const READER = 'mock-user-2';

let app: ReturnType<typeof createApp>;
let server: ServerType;
let storageRoot: string;
const providers: WebsocketProvider[] = [];

beforeAll(async () => {
  storageRoot = mkdtempSync(join(tmpdir(), 'primer-live-'));
  // The same chain production runs: API keys, OAuth tokens, then (here only)
  // the mock persona cookie.
  const userResolver = composeResolvers(makeBearerResolver(), makeOAuthBearerResolver(), mockResolver);
  app = createApp({ storage: new FilesystemStorage(storageRoot), notifier: new NoopNotifier(), userResolver });
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: Number(process.env.LIVE_TEST_PRIMER_PORT) }, () => resolve());
  });
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(storageRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.insert(users).values({ id: READER, email: 'mock-reviewer@polygon.technology', displayName: 'Mock Reviewer' }).onConflictDoNothing();
});

afterEach(() => {
  for (const p of providers.splice(0)) p.destroy();
});

async function createDoc(visibility: 'org' | 'private'): Promise<string> {
  const id = uuidv7();
  await db.insert(documents).values({ id, title: 'live test', uploaderId: OWNER, visibility, mode: 'live' });
  return id;
}

/** A browser-like client through Node's `ws` (the global WebSocket can't send headers): by default a mock persona by cookie. */
function connect(
  documentId: string,
  userId: string,
  headers: Record<string, string> = { cookie: `${MOCK_USER_COOKIE}=${userId}` },
): { doc: Y.Doc; provider: WebsocketProvider; closes: { code: number; at: number }[] } {
  class HeaderWS extends WS {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers });
    }
  }
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(`${process.env.YHUB_URL!.replace(/^http/, 'ws')}/api/ws/v1`, hubRoom(documentId), doc, {
    WebSocketPolyfill: HeaderWS as unknown as typeof WebSocket,
    // Same-process providers would otherwise sync over BroadcastChannel, past y/hub.
    disableBc: true,
  });
  providers.push(provider);
  const closes: { code: number; at: number }[] = [];
  provider.on('connection-close', (event) => {
    if (event) closes.push({ code: event.code, at: Date.now() });
  });
  return { doc, provider, closes };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const synced = (p: WebsocketProvider) => waitFor(() => p.synced);

/** The root every test writes under, and its text as markup. */
const root = (doc: Y.Doc) => doc.get('doc');
const text = (doc: Y.Doc) => root(doc).toString();

async function serverText(documentId: string): Promise<string> {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, await getDocState(documentId));
  return text(doc);
}

/** Waits until y/hub holds what the client wrote (it applies socket updates asynchronously). */
const reachesHub = (documentId: string, doc: Y.Doc) => waitFor(async () => (await serverText(documentId)) === text(doc));

/** An agent's key, as the write record names it. */
const AGENT_VIA = { kind: 'api_key', authId: 'key-1', label: 'Agent key', agent: null } as const;

/** What an agent's MCP handler does: fetch, change, send only the delta. */
async function agentEdit(documentId: string, runId: string, change: (doc: Y.Doc) => void): Promise<void> {
  const state = await getDocState(documentId);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  change(doc);
  const delta = Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(state));
  await patchDoc(documentId, delta, { actorId: 'agent-1', runId, via: AGENT_VIA });
}

describe('live documents on y/hub', () => {
  it('a writer and a reader both connect; the reader’s update is refused', async () => {
    const documentId = await createDoc('org');
    const writer = connect(documentId, OWNER);
    const reader = connect(documentId, READER);
    await Promise.all([synced(writer.provider), synced(reader.provider)]);

    root(writer.doc).insert(0, 'hello');
    await waitFor(() => text(reader.doc) === 'hello');

    root(reader.doc).insert(0, 'X');
    // A later write from the writer reaches the reader, so the server has
    // processed the reader's message by now; it never reaches anyone.
    root(writer.doc).insert(5, '!');
    await waitFor(() => text(reader.doc).includes('!'));
    expect(text(writer.doc)).toBe('hello!');
    expect(await serverText(documentId)).toBe('hello!');
  });

  it('revoking access closes the reader’s socket with 4401 within 2 s', async () => {
    const documentId = await createDoc('private');
    await db.insert(documentCollaborators).values({ id: uuidv7(), documentId, userId: READER, role: 'commenter', grantedBy: OWNER });
    const reader = connect(documentId, READER);
    await synced(reader.provider);

    const revokedAt = Date.now();
    const res = await app.request(`/api/documents/${documentId}/collaborators/${READER}`, {
      method: 'DELETE',
      headers: { 'x-primer-csrf': '1' },
    });
    expect(res.status).toBe(204);
    await waitFor(() => reader.closes.length > 0, 2_000);
    expect(reader.closes[0].code).toBe(4401);
    expect(reader.closes[0].at - revokedAt).toBeLessThan(2_000);
  });

  it('revoking a bearer token closes the sockets that token opened within 2 s', async () => {
    const documentId = await createDoc('org');
    const { id: tokenId, token } = await seedKey(READER, 'live test', ['documents:read']);
    const agent = connect(documentId, READER, { authorization: `Bearer ${token}` });
    await synced(agent.provider);

    const revokedAt = Date.now();
    const res = await app.request(`/api/tokens/${tokenId}`, {
      method: 'DELETE',
      headers: { 'x-primer-csrf': '1', cookie: `${MOCK_USER_COOKIE}=${READER}` },
    });
    expect(res.status).toBe(200);
    await waitFor(() => agent.closes.length > 0, 2_000);
    expect(agent.closes[0].code).toBe(4401);
    expect(agent.closes[0].at - revokedAt).toBeLessThan(2_000);
  });

  it('a user-level recheck (logout, deactivation) closes that user’s sockets on every document, and only theirs', async () => {
    const [docA, docB] = [await createDoc('private'), await createDoc('private')];
    for (const documentId of [docA, docB]) {
      await db.insert(documentCollaborators).values({ id: uuidv7(), documentId, userId: READER, role: 'commenter', grantedBy: OWNER });
    }
    const readerA = connect(docA, READER);
    const readerB = connect(docB, READER);
    const owner = connect(docA, OWNER);
    await Promise.all([synced(readerA.provider), synced(readerB.provider), synced(owner.provider)]);

    // Access is removed without any per-document recheck; only the user's is sent.
    await db.delete(documentCollaborators).where(eq(documentCollaborators.userId, READER));
    await recheckAccess({ userId: READER });
    await waitFor(() => readerA.closes.length > 0 && readerB.closes.length > 0, 2_000);
    expect(readerA.closes[0].code).toBe(4401);
    expect(readerB.closes[0].code).toBe(4401);
    expect(owner.closes).toEqual([]);
  });

  it('revoking an OAuth grant closes the sockets its tokens opened within 2 s', async () => {
    const documentId = await createDoc('org');
    const token = await seedGrant(READER, 'live grant', ['read']);
    const agent = connect(documentId, READER, { authorization: `Bearer ${token}` });
    await synced(agent.provider);
    const [row] = await db.select().from(liveConnections).where(eq(liveConnections.documentId, documentId));
    const [grant] = await db.select({ id: oauthGrants.id }).from(oauthGrants).where(eq(oauthGrants.label, 'live grant'));
    expect(row!.grantId).toBe(grant!.id);

    const revokedAt = Date.now();
    const res = await app.request(`/api/authorizations/oauth_grant/${grant!.id}`, {
      method: 'DELETE',
      headers: { 'x-primer-csrf': '1', cookie: `${MOCK_USER_COOKIE}=${READER}` },
    });
    expect(res.status).toBe(200);
    await waitFor(() => agent.closes.length > 0, 2_000);
    expect(agent.closes[0].code).toBe(4401);
    expect(agent.closes[0].at - revokedAt).toBeLessThan(2_000);
  });

  it('a bearer socket reads only: its awareness never reaches others, a person reader’s does', async () => {
    const documentId = await createDoc('org');
    const { token } = await seedKey(READER, 'live awareness', ['documents:read']);
    const owner = connect(documentId, OWNER);
    const person = connect(documentId, READER);
    const software = connect(documentId, READER, { authorization: `Bearer ${token}` });
    await Promise.all([synced(owner.provider), synced(person.provider), synced(software.provider)]);

    software.provider.awareness.setLocalStateField('user', { name: 'bot' });
    person.provider.awareness.setLocalStateField('user', { name: 'reader' });
    await waitFor(() => owner.provider.awareness.getStates().has(person.doc.clientID));
    await new Promise((r) => setTimeout(r, 500));
    expect(owner.provider.awareness.getStates().has(software.doc.clientID)).toBe(false);
  });

  it('a socket naming an agent (Primer-Agent) is refused with 400', async () => {
    const documentId = await createDoc('org');
    const { token } = await seedKey(READER, 'live agent', ['documents:read']);
    const ws = new WS(`${process.env.YHUB_URL!.replace(/^http/, 'ws')}/api/ws/v1/${hubRoom(documentId)}`, {
      headers: { authorization: `Bearer ${token}`, 'primer-agent': 'researcher; label="Researcher"' },
    });
    const status = await new Promise<number>((resolve, reject) => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('opened')));
      ws.on('error', () => undefined);
    });
    ws.terminate();
    expect(status).toBe(400);
  });

  it('patchDoc with an ai attribution is visible to a connected client', async () => {
    const documentId = await createDoc('org');
    const writer = connect(documentId, OWNER);
    await synced(writer.provider);
    root(writer.doc).insert(0, 'human ');
    await reachesHub(documentId, writer.doc);

    await agentEdit(documentId, 'run-1', (doc) => root(doc).insert(root(doc).length, 'agent'));
    await waitFor(() => text(writer.doc) === 'human agent');
    expect((await listUpdatedDocs(0)).documentIds).toContain(documentId);
  });

  it('rollbackRun removes only that run’s inserts', async () => {
    // Run A extends a human paragraph's text and the human then types inside
    // run A's text; run B (same agent) adds a paragraph of its own.
    const documentId = await createDoc('org');
    const human = connect(documentId, OWNER);
    await synced(human.provider);
    const p1 = new Y.Node('paragraph');
    root(human.doc).insert(0, [p1]);
    p1.insert(0, 'base ');
    await reachesHub(documentId, human.doc);
    await agentEdit(documentId, 'run-A', (doc) => {
      const p = root(doc).get(0) as Y.Node;
      p.insert(p.length, 'AGENT');
    });
    await agentEdit(documentId, 'run-B', (doc) => {
      const p = new Y.Node('paragraph');
      root(doc).insert(root(doc).length, [p]);
      p.insert(0, 'other run');
    });
    await waitFor(() => text(human.doc) === '<paragraph>base AGENT</paragraph><paragraph>other run</paragraph>');
    p1.insert('base AG'.length, 'human');
    await reachesHub(documentId, human.doc);

    await rollbackRun(documentId, 'run-A', { actorId: 'agent-1', via: AGENT_VIA });
    const expected = '<paragraph>base human</paragraph><paragraph>other run</paragraph>';
    await waitFor(() => text(human.doc) === expected);
    expect(await serverText(documentId)).toBe(expected);

    // The finding run undo ships on: run C inserts a whole block (how a
    // BlockNote block is stored), the human types inside it, run C is undone.
    const blockDoc = await createDoc('org');
    const typist = connect(blockDoc, OWNER);
    await synced(typist.provider);
    await agentEdit(blockDoc, 'run-C', (doc) => {
      const p = new Y.Node('paragraph');
      root(doc).insert(0, [p]);
      p.insert(0, 'agent block');
    });
    await waitFor(() => text(typist.doc) === '<paragraph>agent block</paragraph>');
    (root(typist.doc).get(0) as Y.Node).insert('agent'.length, ' human');
    await reachesHub(blockDoc, typist.doc);
    await rollbackRun(blockDoc, 'run-C', { actorId: 'agent-1', via: AGENT_VIA });
    // Undo deletes the agent's block and the human text typed inside it goes
    // with it: run undo is not safe to ship (LIVE_RUN_UNDO stays off).
    await waitFor(() => text(typist.doc) === '');
    expect(await serverText(blockDoc)).toBe('');
  });
});
