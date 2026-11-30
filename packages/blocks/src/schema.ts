import { BlockNoteSchema, createCodeBlockSpec, createExtension, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { CommentMark } from '@blocknote/core/comments';
import { codeBlockOptions } from '@blocknote/code-block';
import { createReactMathBlockSpec } from '@blocknote/math-block';
import { createReactDiagramBlockSpec } from '@blocknote/diagram-block';
import { calloutBlock } from './callout.tsx';
import { columnBlock, columnListBlock } from './columns.tsx';
import { embedBlock } from './embed.tsx';
import { pdfBlock } from './pdf.tsx';
import { dataTableBlock } from './dataTable.tsx';
import { widgetBlock } from './widget.tsx';

/**
 * Primer's document model, and the one place a block is registered: the API's
 * server editor and the web editor both build from this schema, so a document
 * reads the same everywhere (and agents' ops, Markdown exports and the live
 * editor agree on every block type).
 *
 * To add a block: write it in its own file and add ONE line to `blockSpecs`.
 * Stock BlockNote covers paragraph, headings (toggleable), lists, toggle
 * list item, quote, table, image and file; code, math and Mermaid use
 * BlockNote's MPL-licensed packages (never the GPL `xl-*` add-ons).
 */
export const primerSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    codeBlock: createCodeBlockSpec(codeBlockOptions),
    mathBlock: createReactMathBlockSpec(),
    diagram: createReactDiagramBlockSpec(),
    callout: calloutBlock(),
    columnList: columnListBlock(),
    column: columnBlock(),
    embed: embedBlock(),
    pdf: pdfBlock(),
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
