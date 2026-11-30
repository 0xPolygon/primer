// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { BlockNoteEditor } from '@blocknote/core';
import { primerSchema } from '@primer/blocks';

/** The web editor builds from the same `primerSchema` the API converts with. */
describe('block library in the web editor', () => {
  it('renders every block of the library', async () => {
    const editor = BlockNoteEditor.create({ schema: primerSchema });
    const html = await editor.blocksToFullHTML([
      { type: 'callout', props: { kind: 'warning' }, content: 'Careful' },
      { type: 'toggleListItem', content: 'Toggle title' },
      { type: 'columnList', children: [{ type: 'column', children: [{ type: 'paragraph', content: 'L' }] }, { type: 'column', children: [{ type: 'paragraph', content: 'R' }] }] },
      { type: 'embed', props: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } },
      { type: 'embed', props: { url: 'https://evil.example/page' } },
      { type: 'codeBlock', props: { language: 'typescript' }, content: 'const a = 1;' },
      { type: 'diagram', content: 'graph TD; A-->B' },
      { type: 'mathBlock', content: 'E=mc^2' },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['a', 'b'] }] } },
      { type: 'image', props: { url: 'https://example.com/a.png' } },
      { type: 'pdf', props: { url: 'https://example.com/a.pdf', name: 'Report' } },
    ] as never);
    expect(html).toContain('data-primer-callout="warning"');
    expect(html).toContain('data-content-type="toggleListItem"');
    expect(html).toContain('primer-columns');
    expect(html).toContain('data-content-type="codeBlock"');
    expect(html).toContain('data-content-type="diagram"');
    expect(html).toContain('data-content-type="mathBlock"');
    expect(html).toContain('<table');
    expect(html).toContain('https://example.com/a.png');
    expect(html).toContain('class="primer-pdf-card"');
    expect(html).not.toContain('<object');
    // An allowlisted embed is framed from its player URL only; any other site is a link, never a frame.
    expect(html).toContain('src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"');
    expect(html).not.toContain('src="https://evil.example');
    expect(html).toContain('href="https://evil.example/page"');
  });
});
