import { asc, eq, sql } from 'drizzle-orm';
import type { Node as PmNode } from '@tiptap/pm/model';
import { db } from '../db/client.ts';
import { documents, documentSearchText } from '../db/schema.ts';
import { logger } from '../logger.ts';
import { exportText } from './export.ts';
import { docTabs, withLiveDoc } from './transform.ts';

// A live document's text is indexed up to this many characters.
const MAX_INDEXED_CHARS = 1_000_000;

/** Stores the document's text (one tab's blocks, or all its tabs) as its search body (a no-op when unchanged). */
export async function indexLiveText(documentId: string, tabs: PmNode | { title: string; pm: PmNode }[]): Promise<void> {
  const body = exportText(tabs).slice(0, MAX_INDEXED_CHARS);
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
  await withLiveDoc(documentId, async ({ ydoc }) => indexLiveText(documentId, docTabs(ydoc)));
}

/**
 * Re-indexes live documents, least recently indexed first, so edits people
 * typed (which Primer never sees) reach search. One pass over at most `limit`
 * documents; run it from a scheduled job (`jobs/reindex-live-cli.ts`).
 */
export async function reindexLiveSweep(limit = 200): Promise<{ indexed: number; failed: number }> {
  const rows = await db
    .select({ id: documents.id })
    .from(documents)
    .leftJoin(documentSearchText, eq(documentSearchText.documentId, documents.id))
    .where(sql`${documents.mode} = 'live' AND ${documents.deletedAt} IS NULL`)
    .orderBy(sql`${documentSearchText.indexedAt} ASC NULLS FIRST`, asc(documents.id))
    .limit(limit);
  let indexed = 0;
  let failed = 0;
  for (const { id } of rows) {
    try {
      await reindexLiveDoc(id);
      // Touch the row so the next pass starts with documents not yet seen.
      await db.update(documentSearchText).set({ indexedAt: sql`now()` }).where(eq(documentSearchText.documentId, id));
      indexed += 1;
    } catch (err) {
      failed += 1;
      logger.warn({ err, documentId: id }, 'live search reindex failed');
    }
  }
  return { indexed, failed };
}
