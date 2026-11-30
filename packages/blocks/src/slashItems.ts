import type { BlockNoteEditor } from '@blocknote/core';
import { insertOrUpdateBlockForSlashMenu } from '@blocknote/core/extensions';
import type { DefaultReactSuggestionItem } from '@blocknote/react';
import { getMathSlashMenuItems } from '@blocknote/math-block';
import { getDiagramSlashMenuItems } from '@blocknote/diagram-block';

type Item = Omit<DefaultReactSuggestionItem, 'key'>;

/** The menu keys its rows by `key`: every entry needs its own. */
const keyed = (items: Item[]): DefaultReactSuggestionItem[] => items.map((item) => ({ ...item, key: `primer-${item.title}` }) as DefaultReactSuggestionItem);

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
    { title: 'Callout', subtext: 'Highlight a note, tip or warning', aliases: ['callout', 'alert', 'note', 'warning', 'info', 'admonition'], group, onItemClick: insert({ type: 'callout', props: { kind: 'info' } }) },
    {
      title: 'Columns',
      subtext: 'Lay blocks out side by side',
      aliases: ['columns', 'column', 'layout', 'side by side', 'grid'],
      group,
      onItemClick: insert({
        type: 'columnList',
        children: [
          { type: 'column', children: [{ type: 'paragraph' }] },
          { type: 'column', children: [{ type: 'paragraph' }] },
        ],
      }),
    },
    { title: 'Embed', subtext: 'Show a YouTube, Vimeo, Loom or Figma link in place', aliases: ['embed', 'video', 'youtube', 'vimeo', 'loom', 'figma', 'iframe'], group, onItemClick: insert({ type: 'embed' }) },
    { title: 'PDF', subtext: 'Show a PDF by link', aliases: ['pdf', 'document', 'file'], group, onItemClick: insert({ type: 'pdf' }) },
  ]);
}
