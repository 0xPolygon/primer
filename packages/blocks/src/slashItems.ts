import { createElement } from 'react';
import type { BlockNoteEditor } from '@blocknote/core';
import { insertOrUpdateBlockForSlashMenu } from '@blocknote/core/extensions';
import type { DefaultReactSuggestionItem } from '@blocknote/react';
import { getMathSlashMenuItems } from '@blocknote/math-block';
import { getDiagramSlashMenuItems } from '@blocknote/diagram-block';

type Item = Omit<DefaultReactSuggestionItem, 'key'>;

/** The menu keys its rows by `key`: every entry needs its own. */
const keyed = (items: Item[]): DefaultReactSuggestionItem[] => items.map((item) => ({ ...item, key: `primer-${item.title}` }) as DefaultReactSuggestionItem);

/** A small line icon, matching the stock items' 18px icons. */
const icon = (...paths: string[]) =>
  createElement(
    'svg',
    { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    ...paths.map((d) => createElement('path', { key: d, d })),
  );

/**
 * The `/` menu entries for the blocks stock BlockNote doesn't list: math and
 * Mermaid (from their packages) and Primer's own. Code, table, image, toggle
 * and the rest come from BlockNote's default items. One entry per block, next
 * to its registration in schema.ts.
 */
export function primerSlashItems(editor: BlockNoteEditor<any, any, any>): DefaultReactSuggestionItem[] {
  const insert = (block: object) => () => void insertOrUpdateBlockForSlashMenu(editor as never, block as never);
  const group = 'Advanced';
  return keyed([
    ...getMathSlashMenuItems(editor),
    ...getDiagramSlashMenuItems(editor).map((item) => ({ ...item, aliases: [...(item.aliases ?? []), 'mermaid', 'flowchart', 'chart'] })),
    { title: 'Callout', subtext: 'Highlight a note, tip or warning', aliases: ['callout', 'alert', 'note', 'warning', 'info', 'admonition'], group, icon: icon('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z', 'M12 7v4', 'M12 14h.01'), onItemClick: insert({ type: 'callout', props: { kind: 'info' } }) },
    {
      title: 'Columns',
      subtext: 'Lay blocks out side by side',
      aliases: ['columns', 'column', 'layout', 'side by side', 'grid'],
      group,
      icon: icon('M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M12 3v18'),
      onItemClick: insert({
        type: 'columnList',
        children: [
          { type: 'column', children: [{ type: 'paragraph' }] },
          { type: 'column', children: [{ type: 'paragraph' }] },
        ],
      }),
    },
    { title: 'Embed', subtext: 'Show a YouTube, Vimeo, Loom or Figma link in place', aliases: ['embed', 'video', 'youtube', 'vimeo', 'loom', 'figma', 'iframe'], group, icon: icon('M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z', 'M10 9l5 3-5 3z'), onItemClick: insert({ type: 'embed' }) },
    { title: 'PDF', subtext: 'Show a PDF by link', aliases: ['pdf', 'document', 'file'], group, icon: icon('M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'), onItemClick: insert({ type: 'pdf' }) },
  ]);
}
