import { describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from '@y/y';
import { v7 as uuidv7 } from 'uuid';
import type { UploadResponse } from '@polygonlabs/primer-api-types';
import { createApp } from '../app.ts';
import { db } from '../db/client.ts';
import { externalShares } from '../db/schema.ts';
import { generateShareToken } from '../external/tokens.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { CSRF_HEADERS } from '../test/harness.ts';
import { PAGE_TEXT, writePageText } from './pageText.ts';
import { setLivePageText } from './service.ts';

// A fake y/hub: one in-memory Y.Doc per document, recording every patch.
const hub = vi.hoisted(() => ({
  docs: new Map<string, unknown>(),
  patches: [] as { documentId: string; by: { source: string; actorId: string; runId?: string } }[],
}));
vi.mock('../live/hub-client.ts', async () => {
  const Y = await import('@y/y');
  const doc = (id: string) => {
    if (!hub.docs.has(id)) hub.docs.set(id, new Y.Doc());
    return hub.docs.get(id) as InstanceType<typeof Y.Doc>;
  };
  return {
    hubRoom: (id: string) => `primer/${id}`,
    getDocState: async (id: string) => Y.encodeStateAsUpdate(doc(id)),
    patchDoc: async (documentId: string, update: Uint8Array, by: never) => {
      hub.patches.push({ documentId, by });
      Y.applyUpdate(doc(documentId), update);
    },
    rollbackRun: async () => {},
    deleteDoc: async () => {},
    recheckAccess: async () => {},
  };
});

const PAGE = `<!doctype html><html><head><title>Page</title></head><body>
<h1>Quarterly report</h1>
<p>Revenue grew.</p>
<button onclick="this.textContent='Clicked'">Click me</button>
</body></html>`;

describe('live HTML pages', () => {
  it('a share renders the edited text, escaped, and only at the page’s own pids', async () => {
    const storage = new FilesystemStorage(await mkdtemp(join(tmpdir(), 'primer-page-test-')));
    const app = createApp({ storage, notifier: new NoopNotifier() });
    const fd = new FormData();
    fd.append('file', new Blob([PAGE], { type: 'text/html' }), 'page.html');
    fd.append('title', 'Live page');
    const up = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
    expect(up.status).toBe(200);
    const { documentId } = (await up.json()) as UploadResponse;

    // HTML is live by default; the button is not page text.
    const info = await app.request(`/api/documents/${documentId}/page`, { headers: CSRF_HEADERS });
    expect(((await info.json()) as { texts: Record<string, string> }).texts).toEqual({ p1: 'Quarterly report', p2: 'Revenue grew.' });

    // An agent edits the heading; an unknown pid (the button has none) is refused.
    const agent = { id: 'mock-user-1' };
    expect(await setLivePageText(storage, documentId, agent, { p3: 'Hacked' })).toMatchObject({ ok: false, code: 'bad_request' });
    expect(await setLivePageText(storage, documentId, agent, { p1: 'Yearly report' })).toMatchObject({ ok: true, value: { changed: ['p1'] } });
    expect(hub.patches.at(-1)!.by).toMatchObject({ source: 'ai', actorId: 'mock-user-1' });

    // A person types markup into the paragraph, and a socket writer adds a key that is no pid.
    const ydoc = hub.docs.get(documentId) as Y.Doc;
    writePageText(ydoc, 'p2', 'Revenue grew <script>alert(1)</script>\nby 5%', 'Revenue grew.');
    const junk = new Y.Node();
    ydoc.get(PAGE_TEXT).setAttr('btn', junk);
    junk.insert(0, 'Hacked');

    await db.insert(externalShares).values({ id: uuidv7(), documentId, shareToken: generateShareToken(), createdBy: 'mock-user-1' });
    const res = await app.request(`/api/documents/${documentId}/external-share/freeze`, { method: 'POST', headers: CSRF_HEADERS });
    expect(res.status).toBe(200);
    const { versionId } = (await res.json()) as { versionId: string };
    const html = await (await app.request(`/api/versions/${versionId}/content`, { headers: CSRF_HEADERS })).text();

    expect(html).toContain('<h1 data-pid="p1">Yearly report</h1>');
    expect(html).toContain('<p data-pid="p2">Revenue grew &lt;script&gt;alert(1)&lt;/script&gt;<br>by 5%</p>');
    expect(html).toContain(`<button onclick="this.textContent='Clicked'">Click me</button>`);
    expect(html).not.toContain('Hacked');
    expect(html).not.toContain('<script>alert(1)');
  });
});
