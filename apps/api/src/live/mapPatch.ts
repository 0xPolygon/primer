import * as Y from '@y/y';
import { patchDoc, type HubAttribution } from './hub-client.ts';
import { checkEditResult } from './limits.ts';
import { withLiveDoc } from './transform.ts';

/** The document's root nodes (attribute maps) outside the BlockNote fragment: a record-change signal per collection, and widget label text. */
export const RECORDS_REV_MAP = 'recordsRev';
export const WIDGET_LABELS_MAP = 'widgetLabels';

/**
 * Applies `edit` to the live document's state and sends only the difference to
 * the hub, attributed to `by`. For the document's Y maps (never the editor's
 * fragment: block edits go through editLiveDoc). The hub merges the patch with
 * whatever people did since the state was fetched.
 */
export async function patchLiveDoc(documentId: string, by: HubAttribution, edit: (ydoc: Y.Doc) => void): Promise<void> {
  await withLiveDoc(documentId, async ({ ydoc, state }) => {
    const before = Y.encodeStateVector(ydoc);
    ydoc.transact(() => edit(ydoc));
    const update = Y.encodeStateAsUpdate(ydoc, before);
    checkEditResult(state, update);
    await patchDoc(documentId, update, by);
  });
}

/**
 * Tells every connected client that records of these collections changed. A
 * fresh token per call: clients observe the map and refetch, so the value only
 * has to differ. Best effort by design: the write it follows is committed.
 */
export async function signalRecordsChanged(documentId: string, by: HubAttribution, collections: string[]): Promise<void> {
  if (collections.length === 0) return;
  await patchLiveDoc(documentId, by, (ydoc) => {
    const node = ydoc.get(RECORDS_REV_MAP);
    for (const collection of collections) node.setAttr(collection, crypto.randomUUID());
  });
}
