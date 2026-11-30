import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import { documents } from '../db/schema.ts';
import { docToPm, serverEditor } from '../live/editor.ts';
import { RECORDS_REV_MAP, WIDGET_LABELS_MAP } from '../live/mapPatch.ts';
import { getDocState, hubRoom, patchDoc } from '../live/hub-client.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { writeRecords } from '../records/store.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { draftWidget, getWidget, publishWidget } from './store.ts';

// Against a real y/hub (see vitest.live.config.ts): a connected browser-like
// client sees an agent's record writes and chart redraws, and a person's label
// edit reaches the agent's read.

const OWNER = 'mock-user-1';
const user = { id: OWNER, email: 'mock@polygon.technology', displayName: 'Mock', kind: 'person' as const, viaUserId: null };
let server: ServerType;
let storageRoot: string;
const providers: WebsocketProvider[] = [];

beforeAll(async () => {
  storageRoot = mkdtempSync(join(tmpdir(), 'primer-widgets-live-'));
  const app = createApp({ storage: new FilesystemStorage(storageRoot), notifier: new NoopNotifier(), userResolver: mockResolver });
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: Number(process.env.LIVE_TEST_PRIMER_PORT) }, () => resolve());
  });
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(storageRoot, { recursive: true, force: true });
});
afterEach(() => {
  for (const p of providers.splice(0)) p.destroy();
});

async function liveDoc(): Promise<string> {
  const id = uuidv7();
  await db.insert(documents).values({ id, title: 'live test', uploaderId: OWNER, mode: 'live' });
  const seed = blocksToYDoc(serverEditor(), [{ id: 'a', type: 'paragraph', content: 'Hello' }] as never);
  await patchDoc(id, Y.encodeStateAsUpdate(seed), { source: 'human', actorId: OWNER });
  return id;
}

function connect(documentId: string): { doc: Y.Doc; provider: WebsocketProvider } {
  class CookieWS extends WS {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie: `${MOCK_USER_COOKIE}=${OWNER}` } });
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

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const widgetHash = (doc: Y.Doc): unknown => {
  let hash: unknown;
  docToPm(doc).descendants((n) => {
    if (n.type.name === 'widget') hash = n.attrs.hash;
    return true;
  });
  return hash;
};

const CHART = `export default function render({ rows, tokens }) {
  return (
    <svg viewBox="0 0 760 120" role="img" aria-label="Sales">
      <text data-text-id="title" x="12" y="20" fill={tokens.fg}>Sales</text>
      {rows.map((r, i) => <rect key={r.id} data-row={r.id} data-col="n" x="12" y={30 + i * 14} width={Number(r.n) * 10} height="10" fill={tokens.accent1} />)}
    </svg>
  );
}`;

describe('records and widgets on y/hub', () => {
  it('an agent writes records and a connected client sees the signal and the redrawn chart', async () => {
    const id = await liveDoc();
    const client = connect(id);
    await waitFor(() => client.provider.synced);

    const draft = await draftWidget(user, id, { source: CHART, collection: 'sales' });
    if (!draft.ok) throw new Error(JSON.stringify(draft));
    await publishWidget(user, draft.value.widgetId, draft.value.previewHash);
    await waitFor(() => widgetHash(client.doc) === draft.value.previewHash);

    const signals: string[] = [];
    client.doc.get(RECORDS_REV_MAP).observe(((e: { keysChanged: Set<string> }) => signals.push(...e.keysChanged)) as never);
    const write = await writeRecords(id, user, [{ verb: 'set', collection: 'sales', recordId: 'q1', data: { n: 4 } }], { source: 'ai', actorId: OWNER, runId: 'run-1' });
    expect(write.ok).toBe(true);

    await waitFor(() => signals.includes('sales'));
    await waitFor(() => widgetHash(client.doc) !== draft.value.previewHash && widgetHash(client.doc) !== '');
  });

  it("a person's label edit over the socket is what the agent reads", async () => {
    const id = await liveDoc();
    const client = connect(id);
    await waitFor(() => client.provider.synced);
    const draft = await draftWidget(user, id, { source: CHART, rows: [{ id: 'a', n: 2 }] });
    if (!draft.ok) throw new Error(JSON.stringify(draft));
    await publishWidget(user, draft.value.widgetId, draft.value.previewHash);

    client.doc.get(WIDGET_LABELS_MAP).setAttr(`${draft.value.widgetId}/title`, 'Units sold');
    await waitFor(async () => {
      const read = await getWidget(user, draft.value.widgetId);
      return read.ok && read.value.labels[0]?.text === 'Units sold';
    });
    const state = new Y.Doc();
    Y.applyUpdate(state, await getDocState(id));
    expect(state.get(WIDGET_LABELS_MAP).getAttrs()).toMatchObject({ [`${draft.value.widgetId}/title`]: 'Units sold' });
  });
});
