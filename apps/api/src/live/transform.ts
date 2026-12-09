import type { Node as PmNode } from '@tiptap/pm/model';
import { $prosemirrorDelta, pmnodeToDelta } from '@y/prosemirror';
import * as delta from 'lib0/delta';
import { blockNoteTransformer, docDiffToDelta } from '@blocknote/core/y';
import * as Y from '@y/y';
import { MAIN_TAB, readTabs, tabFragmentName, type Tab } from '@primer/blocks';
import { docToPm, isEmptyDoc } from './editor.ts';
import { getDocState, patchDoc, type HubAttribution } from './hub-client.ts';
import { checkDocBytes, checkEditBytes, withTransformSlot } from './limits.ts';

/** A document state loaded for one call. Nothing here outlives that call. `pm` is the main tab; `bytes` the loaded state's size (for checkEditBytes). */
export type LoadedDoc = { ydoc: Y.Doc; pm: PmNode; bytes: number };

/** A tab of a loaded document, with its blocks. */
export type TabDoc = Tab & { pm: PmNode };

/** Every tab of the document with its blocks, in order. */
export function docTabs(ydoc: Y.Doc): TabDoc[] {
  return readTabs(ydoc).map((tab) => ({ ...tab, pm: docToPm(ydoc, tab.id) }));
}

/**
 * Loads the live document (of `branch`, default main), runs `fn` on it, and
 * always frees the Y.Doc. A branch is a suggestion doc: its formatting is
 * never cleaned up behind the author's back, as Yjs asks of suggestion docs.
 */
export async function withLiveDoc<T>(documentId: string, fn: (doc: LoadedDoc) => Promise<T>, branch?: string): Promise<T> {
  return withTransformSlot(async () => {
    const state = await getDocState(documentId, branch);
    checkDocBytes(state);
    const ydoc = new Y.Doc({ isSuggestionDoc: branch !== undefined });
    try {
      Y.applyUpdate(ydoc, state);
      return await fn({ ydoc, pm: docToPm(ydoc), bytes: state.byteLength });
    } finally {
      ydoc.destroy();
    }
  });
}

/** The tab doesn't exist in the document. */
export class TabNotFoundError extends Error {
  constructor(readonly tab: string) {
    super(`tab ${JSON.stringify(tab)} is not a tab of this document`);
    this.name = 'TabNotFoundError';
  }
}

/** Throws `TabNotFoundError` unless `tab` is one of the document's tabs. */
export function assertTab(ydoc: Y.Doc, tab: string): void {
  if (!readTabs(ydoc).some((t) => t.id === tab)) throw new TabNotFoundError(tab);
}

/**
 * Applies `edit` to one tab of the live document (the main tab by default;
 * of `branch`, default main) and sends only the difference to the hub,
 * attributed to `by`. The hub merges it with whatever people typed since the
 * state was fetched, so there is no revision to guard. Returns the tab's new
 * ProseMirror document and every tab's blocks after the edit (for search), or
 * null when the edit changed nothing (no patch sent).
 */
export async function editLiveDoc(
  documentId: string,
  by: HubAttribution,
  edit: (before: PmNode) => Promise<PmNode>,
  { tab = MAIN_TAB, branch }: { tab?: string; branch?: string } = {},
): Promise<{ after: PmNode; tabs: TabDoc[] } | null> {
  return withLiveDoc(
    documentId,
    async ({ ydoc, bytes }) => {
      assertTab(ydoc, tab);
      const pm = docToPm(ydoc, tab);
      const after = await edit(pm);
      if (after.eq(pm)) return null;
      const fragment = ydoc.get(tabFragmentName(tab));
      const before = Y.encodeStateVector(ydoc);
      // An empty fragment has no blocks to diff against: write the whole tab.
      // Otherwise the ProseMirror diff goes through BlockNote's transformer, as
      // the browser's sync does: its block groups are not one-to-one with the
      // Y fragment's, so a raw ProseMirror delta could delete a group a person
      // just added a block to.
      const change = isEmptyDoc(ydoc, tab)
        ? pmnodeToDelta(after, { transformer: blockNoteTransformer } as never)
        : toYDelta(fragment, pm, after);
      fragment.applyDelta(change as never);
      const update = Y.encodeStateAsUpdate(ydoc, before);
      checkEditBytes(bytes, update);
      await patchDoc(documentId, update, by, branch);
      return { after, tabs: docTabs(ydoc) };
    },
    branch,
  );
}

/** The Y-side delta for turning `before` (the fragment's current projection) into `after`. */
function toYDelta(fragment: ReturnType<Y.Doc['get']>, before: PmNode, after: PmNode): unknown {
  const render = (fragment as any).toDeltaDeep({ renderer: null });
  const t = (blockNoteTransformer as any)({ getState: () => render, schema: before.type.schema })($prosemirrorDelta).init();
  // Teach the transformer the fragment's current shape, then map the view-side diff back.
  t.applyA(delta.cloneDeep(render));
  const diff = docDiffToDelta(before, after);
  return t.applyB(diff).a ?? diff;
}

/** Applies `change` to the document's tab list (the Y.Doc itself, not a tab's blocks) and sends the difference to the hub. */
export async function editLiveTabs(documentId: string, by: HubAttribution, change: (ydoc: Y.Doc) => void): Promise<Tab[]> {
  return withLiveDoc(documentId, async ({ ydoc, bytes }) => {
    const before = Y.encodeStateVector(ydoc);
    change(ydoc);
    const update = Y.encodeStateAsUpdate(ydoc, before);
    checkEditBytes(bytes, update);
    await patchDoc(documentId, update, by);
    return readTabs(ydoc);
  });
}
