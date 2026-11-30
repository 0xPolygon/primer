import { describe, expect, it } from 'vitest';
import * as Y from '@y/y';
import { addTab, deleteTab, embedSrc, httpUrl, readTabs, renameTab } from '../src/index.ts';

/** Two peers that have synced once; changes then merge in both directions. */
function peers(): [Y.Doc, Y.Doc, () => void] {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const sync = () => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  };
  return [a, b, sync];
}

describe('tabs', () => {
  it('a tab added by one client appears in another, and concurrent add, rename and delete merge', () => {
    const [a, b, sync] = peers();
    const keep = addTab(a, 'Keep')!;
    const gone = addTab(a, 'Gone')!;
    sync();
    expect(readTabs(b).map((t) => t.title)).toEqual(['', 'Keep', 'Gone']);
    // A adds a tab and renames Keep while B deletes Gone.
    const added = addTab(a, 'Added')!;
    renameTab(a, keep.id, 'Kept');
    deleteTab(b, gone.id);
    sync();
    const titles = (doc: Y.Doc) => readTabs(doc).map((t) => t.title);
    expect(titles(a)).toEqual(titles(b));
    expect(titles(a)).toEqual(['', 'Kept', 'Added']);
    expect(readTabs(a).map((t) => t.id)).toContain(added.id);
  });
});

describe('embed and link safety', () => {
  it('frames only allowlisted https players and never other schemes', () => {
    expect(embedSrc('https://youtu.be/dQw4w9WgXcQ')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
    expect(embedSrc('https://vimeo.com/123456')).toBe('https://player.vimeo.com/video/123456');
    expect(embedSrc('http://youtu.be/dQw4w9WgXcQ')).toBe('');
    expect(embedSrc('https://evil.example/watch?v=abc')).toBe('');
    expect(embedSrc('javascript:alert(1)')).toBe('');
    expect(httpUrl('javascript:alert(1)')).toBe('');
    expect(httpUrl('https://example.com/a.pdf')).toBe('https://example.com/a.pdf');
  });
});
