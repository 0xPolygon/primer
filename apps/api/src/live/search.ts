import { eq, sql } from 'drizzle-orm';
import * as Y from '@y/y';
import { db } from '../db/client.ts';
import { documents, documentSearchText } from '../db/schema.ts';
import { readPageTexts } from '../page/pageText.ts';
import { exportText } from './export.ts';
import { docTabs, withLiveDoc } from './transform.ts';

// A live document's text is indexed up to this many characters.
const MAX_INDEXED_CHARS = 1_000_000;

/** Stores `text` as the document's search body (a no-op when unchanged).
 *  `ifAbsent`: only when the document has none yet (a seed never overwrites a later edit's text). */
export async function indexLiveText(documentId: string, text: string, opts: { ifAbsent?: boolean } = {}): Promise<void> {
  // Postgres text can't hold NUL, which Yjs text can.
  const body = text.replaceAll('\u0000', '').slice(0, MAX_INDEXED_CHARS);
  const insert = db.insert(documentSearchText).values({ documentId, body });
  if (opts.ifAbsent) {
    await insert.onConflictDoNothing();
    return;
  }
  await insert
    .onConflictDoUpdate({
      target: documentSearchText.documentId,
      set: { body, indexedAt: sql`now()` },
      setWhere: sql`${documentSearchText.body} IS DISTINCT FROM ${body}`,
    });
}

/** A live HTML page's text, one element per paragraph: what search indexes. */
export function pageSearchText(ydoc: Y.Doc): string {
  return [...readPageTexts(ydoc).values()].filter((t) => t.trim() !== '').join('\n\n');
}

/** Rebuilds one live document's search body from the hub: every tab's blocks, or a page's text. */
export async function reindexLiveDoc(documentId: string): Promise<void> {
  const [doc] = await db.select({ format: documents.format }).from(documents).where(eq(documents.id, documentId));
  const page = doc?.format === 'html';
  await withLiveDoc(documentId, async ({ ydoc }) => indexLiveText(documentId, page ? pageSearchText(ydoc) : exportText(docTabs(ydoc))));
}
