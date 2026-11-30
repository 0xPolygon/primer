import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { db } from '../db/client.ts';
import { versions } from '../db/schema.ts';
import { transformHtml } from '../upload/htmlPipeline.ts';
import { markdownToHtml } from '../upload/markdown.ts';
import type { Storage } from '../storage/types.ts';
import { exportMarkdown } from './export.ts';
import { freezeLiveBlocks, placeDrawings } from './frozenBlocks.ts';
import { withLiveDoc } from './transform.ts';

export type FrozenVersion = { versionId: string; versionNumber: number };

/**
 * Renders the live document as it is now and stores it as a new immutable
 * version, which the existing share path serves. Called only when a live
 * document is shared; nothing here rebuilds live state from an export.
 */
export async function freezeLiveDocument(
  storage: Storage,
  documentId: string,
  versionNote = 'Frozen copy of the live document, made for sharing',
): Promise<FrozenVersion> {
  const live = await withLiveDoc(documentId, async ({ pm }) => exportMarkdown(pm));
  const { markdown, drawings } = await freezeLiveBlocks(documentId, live);
  const converted = markdownToHtml(markdown);
  converted.html = placeDrawings(converted.html, drawings);
  if (converted.bodyIsEmpty) throw new FreezeError('The document is empty; there is nothing to share yet.');
  const transformed = transformHtml(converted.html, { themeManaged: true });
  if (!transformed.ok) throw new FreezeError(transformed.message);

  const versionId = uuidv7();
  const storageKey = `v1/${versionId}.html`;
  const bytes = new TextEncoder().encode(transformed.html);
  await storage.put(storageKey, bytes);
  try {
    const [maxRow] = (await db.execute(sql`
      SELECT COALESCE(MAX(version_number), 0)::int AS max_n FROM versions WHERE document_id = ${documentId}
    `)) as unknown as { max_n: number }[];
    const versionNumber = (maxRow?.max_n ?? 0) + 1;
    await db.insert(versions).values({ id: versionId, documentId, versionNumber, storageKey, sizeBytes: bytes.byteLength, versionNote });
    return { versionId, versionNumber };
  } catch (err) {
    try {
      await storage.delete(storageKey);
    } catch {
      // The orphaned object is harmless; the DB error is the one to report.
    }
    throw err;
  }
}

/** The document can't be frozen as it is (empty, or the render was refused). */
export class FreezeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FreezeError';
  }
}
