import { JSDOM } from 'jsdom';
import type { Node as PmNode } from '@tiptap/pm/model';
import {
  BlockNoteEditor,
  blocksToMarkdown,
  blockToNode,
  createExternalHTMLExporter,
  type Block,
  type PartialBlock,
} from '@blocknote/core';
import { CommentsExtension } from '@blocknote/core/comments';
import { MAIN_TAB, primerSchema, tabFragmentName } from '@primer/blocks';
import { _prosemirrorJSONToBlocks, blockNoteTransformer } from '@blocknote/core/y';
import { ynodeToPmnode } from '@y/prosemirror';
import type * as Y from '@y/y';

/** The main tab's fragment: the one BlockNote's collaboration binds by default. Other tabs: `tabFragmentName`. */
export const LIVE_FRAGMENT = tabFragmentName(MAIN_TAB);

type Editor = BlockNoteEditor<any, any, any>;
export type LiveBlock = Block;

let editor: Editor | null = null;
let dom: Window | null = null;

/**
 * The one JSDOM window every conversion shares (a window per call is slow and
 * leaks). BlockNote's HTML and Markdown conversions read the global document,
 * so it is bound once, as @blocknote/server-util does.
 */
function serverDocument(): Document {
  if (!dom) {
    dom = new JSDOM().window as unknown as Window;
    if (typeof globalThis.window === 'undefined' && typeof globalThis.document === 'undefined') {
      Object.assign(globalThis, { window: dom, document: dom.document });
    }
  }
  return dom.document;
}

/**
 * The one headless editor. It carries BlockNote's comment mark so a document's
 * commented text keeps its marks through a server-side transform. Comment
 * threads themselves stay in Primer; the thread store is never called here.
 *
 * This is @blocknote/server-util's conversion surface rebuilt on core:
 * server-util depends on Yjs 13, which no part of this service may import.
 */
export function serverEditor(): Editor {
  serverDocument();
  editor ??= BlockNoteEditor.create({
    schema: primerSchema,
    extensions: [CommentsExtension({ threadStore: {} as never, resolveUsers: async () => [] })],
  } as never) as Editor;
  return editor;
}

/** A tab's blocks as ProseMirror, read straight from its Y fragment (marks and all). */
export function docToPm(ydoc: Y.Doc, tab: string = MAIN_TAB): PmNode {
  const schema = serverEditor().pmSchema;
  const fragment = ydoc.get(tabFragmentName(tab));
  if (fragment.length === 0) return schema.topNodeType.createAndFill()!;
  return ynodeToPmnode(fragment as never, schema, { transformer: blockNoteTransformer, renderer: null } as never);
}

/** Whether a tab's fragment holds no content yet (a tab nobody has written to). */
export function isEmptyDoc(ydoc: Y.Doc, tab: string = MAIN_TAB): boolean {
  return ydoc.get(tabFragmentName(tab)).length === 0;
}

/**
 * BlockNote blocks of a ProseMirror document. Marks BlockNote's block JSON has
 * no style for (the comment mark, attribution marks) are dropped from the
 * copy: they never reach an agent's read or an export.
 */
export function pmToBlocks(pm: PmNode): LiveBlock[] {
  const known = new Set(Object.keys(serverEditor().schema.styleSchema));
  known.add('link');
  const strip = (node: any): any => {
    if (Array.isArray(node.marks)) {
      const marks = node.marks.filter((m: { type: string }) => known.has(m.type));
      if (marks.length > 0) node.marks = marks;
      else delete node.marks;
    }
    if (Array.isArray(node.content)) node.content.forEach(strip);
    return node;
  };
  return _prosemirrorJSONToBlocks(serverEditor(), strip(pm.toJSON())) as LiveBlock[];
}

/** Markdown to blocks. */
export async function markdownToBlocks(markdown: string): Promise<LiveBlock[]> {
  serverDocument();
  return (await serverEditor().tryParseMarkdownToBlocks(markdown)) as LiveBlock[];
}

/** An HTML fragment to blocks. */
export async function htmlToBlocks(html: string): Promise<LiveBlock[]> {
  serverDocument();
  return (await serverEditor().tryParseHTMLToBlocks(html)) as LiveBlock[];
}

/** A block, as a `blockContainer` node (children included). */
export function blockToPm(block: PartialBlock<any, any, any>): PmNode {
  return blockToNode(block as never, serverEditor().pmSchema);
}

export async function blocksToMarkdownText(blocks: LiveBlock[]): Promise<string> {
  const doc = serverDocument();
  return blocksToMarkdown(blocks as never, serverEditor().pmSchema, serverEditor(), { document: doc });
}

export async function blocksToHtml(blocks: LiveBlock[]): Promise<string> {
  const doc = serverDocument();
  const exporter = createExternalHTMLExporter(serverEditor().pmSchema, serverEditor());
  return exporter.exportBlocks(blocks as never, { document: doc });
}
