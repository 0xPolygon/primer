import { sql } from 'drizzle-orm';
import type { Node as PmNode } from '@tiptap/pm/model';
import { db } from '../db/client.ts';
import { documentSearchText } from '../db/schema.ts';
import { exportText } from './export.ts';
import { withLiveDoc } from './transform.ts';

// A live document's text is indexed up to this many characters.
const MAX_INDEXED_CHARS = 1_000_000;

/** Stores `pm`'s text as the document's search body (a no-op when unchanged).
 *  `ifAbsent`: only when the document has none yet (a seed never overwrites a later edit's text). */
export async function indexLiveText(documentId: string, pm: PmNode, opts: { ifAbsent?: boolean } = {}): Promise<void> {
  // Postgres text can't hold NUL, which Yjs text can.
  const body = exportText(pm).replaceAll('\u0000', '').slice(0, MAX_INDEXED_CHARS);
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

/** Rebuilds one live document's search body from the hub. */
export async function reindexLiveDoc(documentId: string): Promise<void> {
  await withLiveDoc(documentId, async ({ pm }) => indexLiveText(documentId, pm));
}
