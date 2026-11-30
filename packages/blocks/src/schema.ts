import { BlockNoteSchema, createExtension, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { CommentMark } from '@blocknote/core/comments';
import { dataTableBlock } from './dataTable.tsx';
import { widgetBlock } from './widget.tsx';

/**
 * Primer's document model, and the one place a block is registered: the API's
 * server editor and the web editor both build from this schema, so a document
 * reads the same everywhere (and agents' ops, Markdown exports and the live
 * editor agree on every block type).
 *
 * To add a block: write it in its own file and add ONE line to `blockSpecs`.
 */
export const primerSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    widget: widgetBlock(),
    dataTable: dataTableBlock(),
  },
  inlineContentSpecs: { ...defaultInlineContentSpecs },
});

export type PrimerSchema = typeof primerSchema;

/**
 * BlockNote's `comment` mark, registered without the comments UI. Comment
 * marks are part of the document (they anchor threads), so every editor that
 * opens a Y.Doc must know the mark: y-prosemirror deletes text whose marks the
 * schema doesn't know. The web editor swaps this for BlockNote's
 * CommentsExtension, which registers the same mark.
 */
export const commentMarkExtension = createExtension({
  key: 'primerCommentMark',
  tiptapExtensions: [CommentMark],
});
