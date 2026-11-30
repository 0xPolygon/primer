import type { Node as PmNode } from '@tiptap/pm/model';
import { pmnodeToDelta } from '@y/prosemirror';
import { blockNoteTransformer, docDiffToDelta } from '@blocknote/core/y';
import * as Y from '@y/y';
import { MAIN_TAB, readTabs, tabFragmentName, type Tab } from '@primer/blocks';
import { docToPm, isEmptyDoc } from './editor.ts';
import { getDocState, patchDoc, type HubAttribution } from './hub-client.ts';
import { checkDocBytes, withTransformSlot } from './limits.ts';

/** A document state loaded for one call. Nothing here outlives that call. */
export type LoadedDoc = { ydoc: Y.Doc; pm: PmNode };

/** A tab of a loaded document, with its blocks. */
export type TabDoc = Tab & { pm: PmNode };

/** Every tab of the document with its blocks, in order. */
export function docTabs(ydoc: Y.Doc): TabDoc[] {
  return readTabs(ydoc).map((tab) => ({ ...tab, pm: docToPm(ydoc, tab.id) }));
}

/** Loads the live document, runs `fn` on it, and always frees the Y.Doc. `pm` is the main tab. */
export async function withLiveDoc<T>(documentId: string, fn: (doc: LoadedDoc) => Promise<T>): Promise<T> {
  return withTransformSlot(async () => {
    const state = await getDocState(documentId);
    checkDocBytes(state);
    const ydoc = new Y.Doc();
    try {
      Y.applyUpdate(ydoc, state);
      return await fn({ ydoc, pm: docToPm(ydoc) });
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
 * Applies `edit` to one tab of the live document (the main tab by default)
 * and sends only the difference to the hub, attributed to `by`. The hub
 * merges it with whatever people typed since the state was fetched, so there
 * is no revision to guard. Returns the tab's new ProseMirror document and
 * every tab's blocks after the edit (for search), or null when the edit
 * changed nothing (no patch sent).
 */
export async function editLiveDoc(
  documentId: string,
  by: HubAttribution,
  edit: (before: PmNode) => Promise<PmNode>,
  tab: string = MAIN_TAB,
): Promise<{ after: PmNode; tabs: TabDoc[] } | null> {
  return withLiveDoc(documentId, async ({ ydoc }) => {
    assertTab(ydoc, tab);
    const pm = docToPm(ydoc, tab);
    const after = await edit(pm);
    if (after.eq(pm)) return null;
    const fragment = ydoc.get(tabFragmentName(tab));
    const before = Y.encodeStateVector(ydoc);
    // An empty fragment has no blocks to diff against: write the whole document.
    const delta = isEmptyDoc(ydoc, tab)
      ? pmnodeToDelta(after, { transformer: blockNoteTransformer } as never)
      : docDiffToDelta(pm, after);
    fragment.applyDelta(delta as never);
    await patchDoc(documentId, Y.encodeStateAsUpdate(ydoc, before), by);
    return { after, tabs: docTabs(ydoc) };
  });
}

/** Applies `change` to the document's tab list (the Y.Doc itself, not a tab's blocks) and sends the difference to the hub. */
export async function editLiveTabs(documentId: string, by: HubAttribution, change: (ydoc: Y.Doc) => void): Promise<Tab[]> {
  return withLiveDoc(documentId, async ({ ydoc }) => {
    const before = Y.encodeStateVector(ydoc);
    change(ydoc);
    const update = Y.encodeStateAsUpdate(ydoc, before);
    await patchDoc(documentId, update, by);
    return readTabs(ydoc);
  });
}
