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
import { addTab, readTabs, tabFragmentName } from '@primer/blocks';
import { createApp } from '../app.ts';
import { mockResolver, MOCK_USER_COOKIE } from '../auth/resolver.ts';
import { db } from '../db/client.ts';
import { documents, users } from '../db/schema.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { docToPm, serverEditor } from './editor.ts';
import { hubRoom } from './hub-client.ts';
import { editLive, editLiveTabsFor } from './service.ts';
import { sessionProvenance } from '../lib/provenance.ts';

// Against a real y/hub (see vitest.live.config.ts): tabs and their fragments
// travel through y/hub's sockets and patches like any other part of the document.

const OWNER = 'mock-user-1';
const OWNER_USER = { id: OWNER, email: 'mock@polygon.technology', displayName: 'Mock', via: sessionProvenance(OWNER) };
const READER = 'mock-user-2';

let server: ServerType;
let storageRoot: string;
const providers: WebsocketProvider[] = [];

beforeAll(async () => {
  storageRoot = mkdtempSync(join(tmpdir(), 'primer-live-blocks-'));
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
  await db.insert(users).values({ id: READER, email: 'mock-reviewer@polygon.technology', displayName: 'Mock Reviewer' }).onConflictDoNothing();
});
afterEach(() => {
  for (const p of providers.splice(0)) p.destroy();
});

function connect(documentId: string, userId: string): { doc: Y.Doc; provider: WebsocketProvider } {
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
  });
  providers.push(provider);
  return { doc, provider };
}

async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('tabs on y/hub', () => {
  it('a tab one client adds, and blocks an agent writes into it, reach another client', async () => {
    const documentId = uuidv7();
    await db.insert(documents).values({ id: documentId, title: 'tabs live', uploaderId: OWNER, visibility: 'org', mode: 'live' });
    const writer = connect(documentId, OWNER);
    const reader = connect(documentId, READER);
    await waitFor(() => writer.provider.synced && reader.provider.synced);

    // The writer adds a tab and writes a block in its fragment, as the editor does.
    const tab = addTab(writer.doc, 'Notes', 'notes')!;
    const seeded = blocksToYDoc(serverEditor(), [{ id: 'n1', type: 'paragraph', content: 'Written by a person' }] as never, tabFragmentName(tab.id));
    Y.applyUpdate(writer.doc, Y.encodeStateAsUpdate(seeded));
    await waitFor(() => readTabs(reader.doc).some((t) => t.id === 'notes') && docToPm(reader.doc, 'notes').textContent.includes('Written by a person'));

    // An agent writes a callout into that tab through the same ops as MCP, and adds a second tab.
    const out = await editLive(documentId, OWNER_USER, [{ op: 'add', position: 'end', blocks: [{ json: { type: 'callout', props: { kind: 'warning' }, content: 'Agent callout' } }] }], 'notes');
    expect(out.ok).toBe(true);
    const tabs = await editLiveTabsFor(documentId, OWNER_USER, [{ op: 'add', title: 'From agent', id: 'agent-tab' }]);
    expect(tabs.ok).toBe(true);
    await waitFor(() => {
      const names = readTabs(reader.doc).map((t) => t.id);
      return names.includes('agent-tab') && docToPm(reader.doc, 'notes').textContent.includes('Agent callout');
    });
    expect(docToPm(reader.doc, 'notes').toString()).toContain('callout');
    // The first tab was never touched.
    expect(docToPm(reader.doc).textContent).toBe('');
  });
});
