import type { Node as PmNode } from '@tiptap/pm/model';
import { pmnodeToDelta } from '@y/prosemirror';
import { blockNoteTransformer, docDiffToDelta } from '@blocknote/core/y';
import * as Y from '@y/y';
import { docToPm, isEmptyDoc, LIVE_FRAGMENT } from './editor.ts';
import { getDocState, patchDoc, type HubAttribution } from './hub-client.ts';
import { checkDocBytes, withTransformSlot } from './limits.ts';

/** A document state loaded for one call. Nothing here outlives that call. */
export type LoadedDoc = { ydoc: Y.Doc; pm: PmNode };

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
      return await fn({ ydoc, pm: docToPm(ydoc) });
    } finally {
      ydoc.destroy();
    }
  });
}

/**
 * Applies `edit` to the live document and sends only the difference to the
 * hub, attributed to `by`. The hub merges it with whatever people typed since
 * the state was fetched, so there is no revision to guard. Returns the new
 * ProseMirror document, or null when the edit changed nothing (no patch sent).
 */
export async function editLiveDoc(
  documentId: string,
  by: HubAttribution,
  edit: (before: PmNode) => Promise<PmNode>,
  branch?: string,
): Promise<{ after: PmNode } | null> {
  return withLiveDoc(documentId, async ({ ydoc, pm }) => {
    const after = await edit(pm);
    if (after.eq(pm)) return null;
    const fragment = ydoc.get(LIVE_FRAGMENT);
    const before = Y.encodeStateVector(ydoc);
    // An empty fragment has no blocks to diff against: write the whole document.
    const delta = isEmptyDoc(ydoc)
      ? pmnodeToDelta(after, { transformer: blockNoteTransformer } as never)
      : docDiffToDelta(pm, after);
    fragment.applyDelta(delta as never);
    await patchDoc(documentId, Y.encodeStateAsUpdate(ydoc, before), by, branch);
    return { after };
  }, branch);
}
