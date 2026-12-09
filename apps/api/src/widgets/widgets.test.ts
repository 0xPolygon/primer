import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { blocksToYDoc } from '@blocknote/core/y';
import * as Y from '@y/y';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../app.ts';
import { db } from '../db/client.ts';
import { documents, externalShares, widgets } from '../db/schema.ts';
import { generateShareToken } from '../external/tokens.ts';
import { docToPm, serverEditor } from '../live/editor.ts';
import { applyOps } from '../live/ops.ts';
import { editLiveDoc } from '../live/transform.ts';
import { RECORDS_REV_MAP, WIDGET_LABELS_MAP } from '../live/mapPatch.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { readRecords, writeRecords } from '../records/store.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { CSRF_HEADERS } from '../test/harness.ts';
import { WIDGET_TOOL_HANDLERS } from '../mcp/widgetTools.ts';
import { draftWidget, getWidget, publishWidget } from './store.ts';
import { sessionProvenance } from '../lib/provenance.ts';

// A fake y/hub: one in-memory Y.Doc per document. The "connected client" is a
// second Y.Doc that receives every update the hub applies, as a socket would.
const hub = vi.hoisted(() => ({ docs: new Map<string, unknown>(), clients: new Map<string, unknown[]>() }));
vi.mock('../live/hub-client.ts', async () => {
  const Y = await import('@y/y');
  return {
    hubRoom: (id: string) => `primer/${id}`,
    getDocState: async (id: string) => Y.encodeStateAsUpdate(hub.docs.get(id) as never),
    patchDoc: async (documentId: string, update: Uint8Array) => {
      Y.applyUpdate(hub.docs.get(documentId) as never, update);
      for (const client of hub.clients.get(documentId) ?? []) Y.applyUpdate(client as never, update);
    },
    rollbackRun: async () => {},
    deleteDoc: async () => {},
    recheckAccess: async () => {},
    HubUnavailableError: class HubUnavailableError extends Error {},
  };
});

const user = { id: 'mock-user-1', email: 'mock@polygon.technology', displayName: 'Mock', via: sessionProvenance('mock-user-1') };
const BAR_CHART = `export default function render({ rows, tokens }) {
  return (
    <svg viewBox="0 0 760 120" role="img" aria-label="Sales">
      <text data-text-id="title" x="12" y="20" fill={tokens.fg}>Sales</text>
      {rows.map((r, i) => <rect key={r.id} data-row={r.id} data-col="n" x="12" y={30 + i * 14} width={Number(r.n) * 10} height="10" fill={tokens.accent1} />)}
    </svg>
  );
}`;

async function liveDoc(): Promise<{ id: string; ydoc: Y.Doc; client: Y.Doc }> {
  const id = uuidv7();
  await db.insert(documents).values({ id, title: 'Live doc', uploaderId: user.id, mode: 'live' });
  const ydoc = blocksToYDoc(serverEditor(), [{ id: 'a', type: 'paragraph', content: 'Hello' }] as never);
  hub.docs.set(id, ydoc);
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(ydoc));
  hub.clients.set(id, [client]);
  return { id, ydoc, client };
}

const blockProps = (ydoc: Y.Doc, type: string): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = [];
  docToPm(ydoc).descendants((n) => {
    if (n.type.name === type) out.push(n.attrs);
    return true;
  });
  return out;
};

beforeEach(() => {
  hub.docs.clear();
  hub.clients.clear();
});

describe('shared records, data tables and charts in a live document', () => {
  it('an agent writes records and the connected client, the bound chart and the share see them', async () => {
    const { id, ydoc, client } = await liveDoc();
    const seen: string[] = [];
    client.get(RECORDS_REV_MAP).observe((e: { keysChanged: Set<string> }) => seen.push(...e.keysChanged));

    // A chart bound to the "sales" collection, published while it is empty.
    const draft = await draftWidget(user, id, { source: BAR_CHART, collection: 'sales' });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect((await publishWidget(user, draft.value.widgetId, draft.value.previewHash)).ok).toBe(true);
    const before = blockProps(ydoc, 'widget')[0]!.hash;
    expect(before).toBe(draft.value.previewHash);

    const write = await writeRecords(
      id,
      user,
      [
        { verb: 'set', collection: 'sales', recordId: 'q1', data: { n: 3 } },
        { verb: 'set', collection: 'sales', recordId: 'q2', data: { n: 5 } },
      ],
      { actorId: user.id, runId: 'run-1', via: { kind: 'session', authId: null, label: null, agent: null } },
    );
    expect(write).toMatchObject({ ok: true, value: { applied: 2, collections: ['sales'] } });

    // The connected client is told which collection changed, and reads the rows.
    expect(seen).toContain('sales');
    const read = await readRecords(id, user, { collection: 'sales' });
    expect(read.ok && read.value.records?.map((r) => [r.recordId, r.data.n])).toEqual([['q1', 3], ['q2', 5]]);
    // An agent reads them fenced as untrusted data, numbers still numbers.
    const viaMcp = await WIDGET_TOOL_HANDLERS.primer_read_records({ documentId: id, collection: 'sales' }, user);
    expect(JSON.parse((viaMcp.content[0] as { text: string }).text).records[0]).toMatchObject({ recordId: 'q1', data: { untrusted: { n: 3 } } });

    // The chart redrew from the records: new hash in the document, two bars in the image.
    const after = blockProps(ydoc, 'widget')[0]!.hash;
    expect(after).not.toBe(before);
    const [row] = await db.select().from(widgets).where(eq(widgets.id, draft.value.widgetId));
    expect(row!.publishedHash).toBe(after);
    expect((row!.publishedSvgLight!.match(/<rect/g) ?? []).length).toBe(2);

    // A stale expectVersion is refused with a fix, and writes nothing.
    const stale = await writeRecords(id, user, [{ verb: 'set', collection: 'sales', recordId: 'q1', data: { n: 9 }, expectVersion: 7 }], { actorId: user.id, via: { kind: 'session', authId: null, label: null, agent: null } });
    expect(stale).toMatchObject({ ok: false, code: 'bad_request' });

    // The shared export freezes the table's records and the chart's drawing.
    await db.insert(externalShares).values({ id: uuidv7(), documentId: id, shareToken: generateShareToken(), createdBy: user.id });
    await editLiveDoc(id, { actorId: user.id, via: { kind: 'session', authId: null, label: null, agent: null } }, async (b) =>
      (await applyOps(b, [{ op: 'add', position: 'end', blocks: [{ json: { type: 'dataTable', props: { collection: 'sales', columns: '[{"key":"n","label":"Units"}]' } } }] }])).doc,
    );
    const app = createApp({ storage: new FilesystemStorage(await mkdtemp(join(tmpdir(), 'primer-widgets-'))), notifier: new NoopNotifier() });
    const res = await app.request(`/api/documents/${id}/external-share/freeze`, { method: 'POST', headers: CSRF_HEADERS });
    expect(res.status).toBe(200);
    const { versionId } = (await res.json()) as { versionId: string };
    const html = await (await app.request(`/api/versions/${versionId}/content`, { headers: CSRF_HEADERS })).text();
    expect(html).toContain('Units');
    expect(html).toContain('<td>5</td>');
    expect(html).toContain('<svg');
  });
});

describe('widgets', () => {
  it('refuses a widget with an illegal construct, and the last good publish stays live', async () => {
    const { id, ydoc } = await liveDoc();
    const ok = await draftWidget(user, id, { source: BAR_CHART, rows: [{ id: 'a', n: 2 }] });
    if (!ok.ok) throw new Error(JSON.stringify(ok));
    expect((await publishWidget(user, ok.value.widgetId, ok.value.previewHash)).ok).toBe(true);
    const good = blockProps(ydoc, 'widget')[0]!.hash;

    for (const bad of [
      `export default function render() { fetch('https://example.com'); return <svg viewBox="0 0 10 10" /> }`,
      `export default function render({ tokens }) { return <svg viewBox="0 0 10 10"><rect width="5" height="5" style="fill:red" /></svg> }`,
      `export default function render() { return <svg viewBox="0 0 10 10"><foreignObject /></svg> }`,
      `import x from 'y'; export default function render() { return <svg viewBox="0 0 10 10" /> }`,
      // A render that returns nothing is a draft mistake, explained like the others.
      `export default function render() { <svg viewBox="0 0 10 10" />; }`,
    ]) {
      const refused = await draftWidget(user, id, { source: bad, widgetId: ok.value.widgetId, rows: [] });
      expect(refused).toMatchObject({ ok: false, code: 'widget_invalid' });
      // The refused draft holds errors, so it can't be published either.
      const publish = await publishWidget(user, ok.value.widgetId, ok.value.previewHash);
      expect(publish.ok).toBe(false);
    }
    expect(blockProps(ydoc, 'widget')[0]!.hash).toBe(good);
    const [row] = await db.select().from(widgets).where(eq(widgets.id, ok.value.widgetId));
    expect(row!.publishedHash).toBe(good);
    expect(row!.publishedSvgLight).toContain('<svg');
  });

  it("a person's label edit is what the agent reads, and survives a republish the agent didn't touch it in", async () => {
    const { id, ydoc, client } = await liveDoc();
    const drafted = await draftWidget(user, id, { source: BAR_CHART, rows: [{ id: 'a', n: 2 }] });
    if (!drafted.ok) throw new Error(JSON.stringify(drafted));
    const { widgetId } = drafted.value;
    await publishWidget(user, widgetId, drafted.value.previewHash);

    // The person edits the title in place: the client writes the labels map, which syncs to the hub.
    const edit = Y.encodeStateVector(client);
    client.get(WIDGET_LABELS_MAP).setAttr(`${widgetId}/title`, 'Units sold');
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(client, edit));

    const read = await getWidget(user, widgetId);
    expect(read.ok && read.value.labels).toEqual([{ textId: 'title', text: 'Units sold', published: 'Sales', edited: true }]);
    const viaMcp = await WIDGET_TOOL_HANDLERS.primer_widget_get({ widgetId }, user);
    expect(JSON.parse((viaMcp.content[0] as { text: string }).text).labels).toEqual([
      { textId: 'title', text: { untrusted: 'Units sold' }, published: { untrusted: 'Sales' }, edited: true },
    ]);

    // The agent redraws the chart with new rows and leaves the title alone: the person's words stay.
    const again = await draftWidget(user, id, { source: BAR_CHART, widgetId, rows: [{ id: 'a', n: 4 }] });
    if (!again.ok) throw new Error(JSON.stringify(again));
    const published = await publishWidget(user, widgetId, again.value.previewHash);
    expect(published.ok).toBe(true);
    const reread = await getWidget(user, widgetId);
    expect(reread.ok && reread.value.labels[0]!.text).toBe('Units sold');
  });
});
