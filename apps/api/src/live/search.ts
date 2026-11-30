import { sql } from 'drizzle-orm';
import type { Node as PmNode } from '@tiptap/pm/model';
import { db } from '../db/client.ts';
import { documentSearchText } from '../db/schema.ts';
import { exportText } from './export.ts';
import { withLiveDoc } from './transform.ts';

// A live document's text is indexed up to this many characters.
const MAX_INDEXED_CHARS = 1_000_000;

/** Stores `pm`'s text as the document's search body (a no-op when unchanged). */
export async function indexLiveText(documentId: string, pm: PmNode): Promise<void> {
  const body = exportText(pm).slice(0, MAX_INDEXED_CHARS);
  await db
    .insert(documentSearchText)
    .values({ documentId, body })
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
