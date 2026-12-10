import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { v7 as uuidv7 } from 'uuid';
import WS from 'ws';
import * as Y from '@y/y';
import { WebsocketProvider } from '@y/websocket';
import { blocksToYDoc } from '@blocknote/core/y';
import { createApp } from '../app.ts';
import { mockResolver, MOCK_USER_COOKIE } from '../auth/resolver.ts';
import { db } from '../db/client.ts';
import { documentCollaborators, documents, users } from '../db/schema.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { docToPm, LIVE_FRAGMENT, serverEditor } from './editor.ts';
import { getDocState, hubRoom, patchDoc, SUGGESTION_BRANCH } from './hub-client.ts';
import { suggestLive } from './suggest.ts';
import { keyProvenance } from '../lib/provenance.ts';

// Against a real y/hub (see vitest.live.config.ts), like hub.live.test.ts.

const OWNER = 'mock-user-1';
const COMMENTER = 'mock-user-2';
// An agent suggesting through the commenter's API key.
const AGENT_KEY = '0193a000-0000-7000-8000-00000000a6e1';

let server: ServerType;
let storageRoot: string;
const providers: WebsocketProvider[] = [];

beforeAll(async () => {
  storageRoot = mkdtempSync(join(tmpdir(), 'primer-suggest-'));
  const app = createApp({ storage: new FilesystemStorage(storageRoot), notifier: new NoopNotifier(), userResolver: mockResolver });
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: Number(process.env.LIVE_TEST_PRIMER_PORT) }, () => resolve());
  });
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(storageRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.insert(users).values({ id: COMMENTER, email: 'mock-reviewer@polygon.technology', displayName: 'Mock Reviewer' }).onConflictDoNothing();
});

afterEach(() => {
  for (const p of providers.splice(0)) p.destroy();
});

/** A private live document of the owner's, with a seeded paragraph and the second persona as commenter. */
async function createDoc(): Promise<string> {
  const id = uuidv7();
  await db.insert(documents).values({ id, title: 'suggest test', uploaderId: OWNER, visibility: 'private', mode: 'live' });
  for (const userId of [COMMENTER]) {
    await db.insert(documentCollaborators).values({ id: uuidv7(), documentId: id, userId, role: 'commenter', grantedBy: OWNER });
  }
  const seed = blocksToYDoc(serverEditor(), [{ id: 'p1', type: 'paragraph', content: 'ship on friday' }] as never);
  await patchDoc(id, Y.encodeStateAsUpdate(seed), { actorId: OWNER, via: { kind: 'session', authId: null, label: null, agent: null } });
  return id;
}

async function textOf(documentId: string, branch?: string): Promise<string> {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, await getDocState(documentId, branch));
  return docToPm(doc).textContent;
}

/** y/hub's record of who wrote what on the suggestion branch. */
async function branchAttributions(documentId: string): Promise<Y.ContentMap> {
  const to = Date.now() + 365 * 24 * 3600 * 1000;
  const res = await fetch(`${process.env.YHUB_URL}/api/changeset/v1/${hubRoom(documentId)}?branch=${SUGGESTION_BRANCH}&from=0&to=${to}&attributions=true`, {
    headers: { 'x-primer-internal': process.env.PRIMER_INTERNAL_SECRET!, accept: 'application/json' },
  });
  expect(res.status).toBe(200);
  const { attributions } = (await res.json()) as { attributions: string };
  return Y.decodeContentMap(new Uint8Array(Buffer.from(attributions, 'base64')));
}

/** Every attribute name and value recorded on a map's ranges. */
function attributesOf(map: Y.IdMap<unknown>): Map<string, Set<unknown>> {
  const out = new Map<string, Set<unknown>>();
  for (const [, ranges] of (map as unknown as { clients: Map<number, { getIds(): { attrs: { name: string; val: unknown }[] }[] }> }).clients) {
    for (const range of ranges.getIds()) {
      for (const { name, val } of range.attrs) out.set(name, (out.get(name) ?? new Set()).add(val));
    }
  }
  return out;
}

function connect(documentId: string, userId: string, branch?: string): { doc: Y.Doc; provider: WebsocketProvider } {
  const cookie = `${MOCK_USER_COOKIE}=${userId}`;
  class CookieWS extends WS {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(`${process.env.YHUB_URL!.replace(/^http/, 'ws')}/api/ws/v1`, hubRoom(documentId), doc, {
    WebSocketPolyfill: CookieWS as unknown as typeof WebSocket,
    disableBc: true,
    params: branch ? { branch } : {},
  });
  providers.push(provider);
  return { doc, provider };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('suggestions on y/hub', () => {
  it('an agent’s suggestion lands on the branch, attributed to the agent, and leaves main alone', async () => {
    const documentId = await createDoc();

    const agent = {
      id: COMMENTER,
      email: 'mock-reviewer@polygon.technology',
      displayName: 'Mock Reviewer',
      via: keyProvenance(COMMENTER, { id: AGENT_KEY, name: 'Suggesting agent' }),
    };
    const out = await suggestLive(documentId, agent, [{ op: 'update', target: 'p1', block: 'ship on monday' }]);
    expect(out).toMatchObject({ ok: true, value: { changed: true } });

    // Main is as the owner left it; the branch holds the proposal.
    expect(await textOf(documentId)).toBe('ship on friday');
    expect(await textOf(documentId, SUGGESTION_BRANCH)).toBe('ship on monday');

    // y/hub recorded who and how (the key), facts only, on what the proposal inserted.
    const { inserts, deletes } = await branchAttributions(documentId);
    expect(attributesOf(inserts).get('insert')).toContain(COMMENTER);
    expect(attributesOf(inserts).get('insert:kind')).toContain('api_key');
    expect(attributesOf(inserts).has('insert:source')).toBe(false);
    expect(attributesOf(inserts).get('insert:actor')).toContain(COMMENTER);
    expect(attributesOf(inserts).get('insert:auth')).toContain(AGENT_KEY);
    expect(attributesOf(deletes).get('delete')).toContain(COMMENTER);
  });

  it('a commenter writes the suggestion branch and never main', async () => {
    const documentId = await createDoc();
    const main = connect(documentId, COMMENTER);
    const branch = connect(documentId, COMMENTER, SUGGESTION_BRANCH);
    await Promise.all([waitFor(() => main.provider.synced), waitFor(() => branch.provider.synced)]);

    const blocks = async (branchName?: string) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, await getDocState(documentId, branchName));
      return doc.get(LIVE_FRAGMENT).length;
    };
    const mainBefore = await blocks();
    expect(mainBefore).toBeGreaterThan(0);

    main.doc.get(LIVE_FRAGMENT).insert(0, [new Y.Node('paragraph')]);
    branch.doc.get(LIVE_FRAGMENT).insert(0, [new Y.Node('paragraph')]);
    // The branch takes the write; main, asked first, has had the same time to.
    await waitFor(async () => (await blocks(SUGGESTION_BRANCH)) === 1);
    expect(await blocks()).toBe(mainBefore);
    expect(await textOf(documentId)).toBe('ship on friday');
  });
});
