import { beforeEach, describe, expect, it, vi } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { blocksToYDoc } from '@blocknote/core/y';
import * as Y from '@y/y';
import { MAIN_TAB, readTabs, tabFragmentName } from '@primer/blocks';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { docToPm, serverEditor } from './editor.ts';
import { exportMarkdown } from './export.ts';
import { editLive, editLiveTabsFor, readLiveDoc } from './service.ts';
import { docTabs } from './transform.ts';
import { sessionProvenance } from '../lib/provenance.ts';

// A fake y/hub: one in-memory Y.Doc per document.
const hub = vi.hoisted(() => ({ docs: new Map<string, unknown>() }));
vi.mock('./hub-client.ts', async () => {
  const Y = await import('@y/y');
  return {
    hubRoom: (id: string) => `primer/${id}`,
    getDocState: async (id: string) => Y.encodeStateAsUpdate(hub.docs.get(id) as never),
    patchDoc: async (id: string, update: Uint8Array) => Y.applyUpdate(hub.docs.get(id) as never, update),
    rollbackRun: async () => {},
    deleteDoc: async () => {},
    recheckAccess: async () => {},
    HubUnavailableError: class HubUnavailableError extends Error {},
  };
});

const me = { id: 'mock-user-1', email: 'mock@polygon.technology', displayName: 'Mock', via: sessionProvenance('mock-user-1') };

async function liveDoc(): Promise<{ id: string; ydoc: Y.Doc }> {
  const id = uuidv7();
  await db.insert(documents).values({ id, title: 'Rich doc', uploaderId: me.id, mode: 'live' });
  const ydoc = blocksToYDoc(serverEditor(), [{ id: 'intro', type: 'paragraph', content: 'Intro' }] as never);
  hub.docs.set(id, ydoc);
  return { id, ydoc };
}

/** One of each block of the library, as an agent writes them. */
const LIBRARY = [
  { type: 'callout', props: { kind: 'warning' }, content: 'Deploys freeze Friday.' },
  { type: 'toggleListItem', content: 'Toggle title', children: [{ type: 'paragraph', content: 'Toggle body' }] },
  {
    type: 'columnList',
    children: [
      { type: 'column', children: [{ type: 'paragraph', content: 'Left column' }] },
      { type: 'column', children: [{ type: 'paragraph', content: 'Right column' }] },
    ],
  },
  { type: 'embed', props: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
  { type: 'codeBlock', props: { language: 'typescript' }, content: 'const answer = 42;' },
  { type: 'diagram', content: 'graph TD; Start-->Finish' },
  { type: 'mathBlock', content: 'E=mc^2' },
  { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Name', 'Role'] }, { cells: ['Ada', 'Engineer'] }] } },
  { type: 'image', props: { url: 'https://example.com/chart.png', caption: 'Chart caption' } },
  { type: 'pdf', props: { url: 'https://example.com/report.pdf', name: 'Quarterly report' } },
];

beforeEach(() => hub.docs.clear());

const COLUMNS = {
  id: 'cols',
  type: 'columnList',
  children: [
    { id: 'c1', type: 'column', children: [{ id: 'p1', type: 'paragraph', content: 'Left' }] },
    { id: 'c2', type: 'column', children: [{ id: 'p2', type: 'paragraph', content: 'Right' }] },
  ],
};

describe('block library and tabs', () => {
  it('agent ops address layout blocks: add, delete, and a column list never keeps fewer than two columns', async () => {
    const { id, ydoc } = await liveDoc();
    const text = () => docToPm(ydoc).toString();
    expect((await editLive(id, me, [{ op: 'add', position: 'end', blocks: [{ json: COLUMNS }] }])).ok).toBe(true);
    // Into a column, before the list, and after it, by the layout blocks' ids.
    expect((await editLive(id, me, [{ op: 'add', at: 'c1', position: 'firstChild', blocks: ['Top of left'] }])).ok).toBe(true);
    expect((await editLive(id, me, [{ op: 'add', at: 'cols', position: 'before', blocks: ['Before list'] }])).ok).toBe(true);
    expect(text()).toMatch(/Intro[\s\S]*Before list[\s\S]*columnList[\s\S]*Top of left[\s\S]*Left[\s\S]*Right/);
    // A paragraph never goes straight into a column list or between its columns.
    const before = text();
    expect(await editLive(id, me, [{ op: 'add', at: 'cols', position: 'firstChild', blocks: ['Stray'] }])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(await editLive(id, me, [{ op: 'add', at: 'c1', position: 'after', blocks: ['Stray'] }])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(await editLive(id, me, [{ op: 'replaceRange', from: 'c1', to: 'c1', blocks: [{ json: { id: 'c1', type: 'paragraph', content: 'Stray' } }] }])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(text()).toBe(before);
    // Replacing the layout with an edited copy may keep its ids.
    expect(
      (await editLive(id, me, [{ op: 'replaceRange', from: 'cols', to: 'cols', blocks: [{ json: { ...COLUMNS, children: [COLUMNS.children[0], { ...COLUMNS.children[1], children: [{ id: 'p2', type: 'paragraph', content: 'Right, edited' }] }] } }] }])).ok,
    ).toBe(true);
    expect(text()).toContain('Right, edited');
    // Deleting a column's only blocks removes the column, and the list dissolves into the one left.
    expect((await editLive(id, me, [{ op: 'delete', target: 'p2' }])).ok).toBe(true);
    expect(text()).not.toContain('columnList');
    expect(text()).toContain('Left');
    expect(text()).not.toContain('Right');
    // Deleting a whole layout block works too.
    expect((await editLive(id, me, [{ op: 'add', position: 'end', blocks: [{ json: { ...COLUMNS, id: 'cols2', children: COLUMNS.children.map((c, i) => ({ ...c, id: `d${i}`, children: [{ id: `q${i}`, type: 'paragraph', content: `Q${i}` }] })) } }] }])).ok).toBe(true);
    expect((await editLive(id, me, [{ op: 'delete', target: 'cols2' }])).ok).toBe(true);
    expect(text()).not.toContain('Q0');
    // update is for content blocks.
    await editLive(id, me, [{ op: 'add', position: 'end', blocks: [{ json: { ...COLUMNS, id: 'cols3', children: COLUMNS.children.map((c, i) => ({ ...c, id: `e${i}`, children: [{ id: `r${i}`, type: 'paragraph', content: 'x' }] })) } }] }]);
    expect(await editLive(id, me, [{ op: 'update', target: 'cols3', block: 'nope' }])).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('an agent adds every block type, reads it back, and the Markdown export contains it', async () => {
    const { id, ydoc } = await liveDoc();
    const out = await editLive(id, me, [{ op: 'add', at: 'intro', position: 'after', blocks: LIBRARY.map((json) => ({ json })) }]);
    expect(out.ok).toBe(true);

    // The server editor reads the same schema the web editor builds from: every type survives.
    const read = await readLiveDoc(id, me, { format: 'json' });
    expect(read.ok && read.value.blocks.map((b) => b.type)).toEqual(
      expect.arrayContaining(['callout', 'toggleListItem', 'columnList', 'column', 'embed', 'codeBlock', 'diagram', 'mathBlock', 'table', 'image', 'pdf']),
    );

    const md = await exportMarkdown(docToPm(ydoc));
    for (const expected of [
      '[!WARNING]',
      'Deploys freeze Friday.',
      'Toggle title',
      'Toggle body',
      'Left column',
      'Right column',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      '```typescript\nconst answer = 42;\n```',
      '```mermaid\ngraph TD; Start-->Finish\n```',
      '$$\nE=mc^2\n$$',
      '| Ada',
      'https://example.com/chart.png',
      '[Quarterly report](https://example.com/report.pdf)',
    ]) {
      expect(md).toContain(expected);
    }
    expect(md.indexOf('Left column')).toBeLessThan(md.indexOf('Right column'));
  });

  it('a tab added by an agent appears for another client, holds its own blocks, and exports after the first tab', async () => {
    const { id, ydoc } = await liveDoc();
    // A second client with the document open: it syncs from the hub's doc.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));

    const added = await editLiveTabsFor(id, me, [{ op: 'add', title: 'Notes', id: 'notes' }]);
    expect(added.ok && added.value.tabs).toEqual([{ id: MAIN_TAB, title: '' }, { id: 'notes', title: 'Notes' }]);
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(other)));
    expect(readTabs(other).map((t) => t.title)).toEqual(['', 'Notes']);

    // Blocks go to the named tab only, in their own fragment.
    const edit = await editLive(id, me, [{ op: 'add', position: 'end', blocks: [{ json: { type: 'callout', props: { kind: 'info' }, content: 'Only in notes' } }] }], 'notes');
    expect(edit.ok).toBe(true);
    expect(ydoc.get(tabFragmentName('notes')).length).toBeGreaterThan(0);
    const main = await readLiveDoc(id, me, { format: 'markdown' });
    expect(main.ok && main.value.blocks.map((b) => b.markdown)).toEqual(['Intro']);
    const notes = await readLiveDoc(id, me, { format: 'markdown', tab: 'notes' });
    expect(notes.ok && notes.value.blocks[0]!.markdown).toContain('Only in notes');

    const md = await exportMarkdown(docTabs(ydoc));
    expect(md.indexOf('Intro')).toBeLessThan(md.indexOf('# Notes'));
    expect(md).toContain('Only in notes');

    // A tab that does not exist is refused with a fix.
    expect(await editLive(id, me, [{ op: 'delete', target: 'x' }], 'missing')).toMatchObject({ ok: false, code: 'bad_request' });
    // The first tab can't be deleted.
    expect(await editLiveTabsFor(id, me, [{ op: 'delete', id: MAIN_TAB }])).toMatchObject({ ok: false, code: 'bad_request' });
    // Deleting a tab deletes its blocks too, so they stop counting toward the document's size.
    expect(await editLiveTabsFor(id, me, [{ op: 'delete', id: 'notes' }])).toMatchObject({ ok: true });
    expect(ydoc.get(tabFragmentName('notes')).length).toBe(0);
    expect(await exportMarkdown(docTabs(ydoc))).not.toContain('Only in notes');
  });
});
