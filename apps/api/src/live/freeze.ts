import { eq } from 'drizzle-orm';
import type { AuthUser } from '../app.ts';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { publishDocument } from '../lib/publish.ts';
import { renderLivePage } from '../page/service.ts';
import type { Storage } from '../storage/types.ts';
import { exportMarkdown } from './export.ts';
import { docTabs, withLiveDoc } from './transform.ts';

export type FrozenVersion = { versionId: string; versionNumber: number };

/**
 * Renders the live document as it is now and publishes it as a new immutable
 * version (the one publish path), which the existing share path serves. A
 * live HTML page is its base's stamped upload with the current text spliced
 * in, escaped. Called only when a live document is shared; nothing here
 * rebuilds live state from an export.
 */
export async function freezeLiveDocument(
  storage: Storage,
  documentId: string,
  actor: AuthUser,
  versionNote = 'Frozen copy of the live document, made for sharing',
): Promise<FrozenVersion> {
  const [doc] = await db.select({ format: documents.format }).from(documents).where(eq(documents.id, documentId));
  const page = doc?.format === 'html';
  let content: string;
  if (page) {
    content = await renderLivePage(storage, documentId);
  } else {
    content = await withLiveDoc(documentId, async ({ ydoc }) => exportMarkdown(docTabs(ydoc)));
    if (content.trim() === '') throw new FreezeError('The document is empty; there is nothing to share yet.');
  }
  const result = await publishDocument(storage, {
    actor,
    documentId,
    content: new TextEncoder().encode(content),
    filename: page ? 'live.html' : 'live.md',
    format: page ? 'html' : 'markdown',
    versionNote,
    liveExport: true,
  });
  if (!result.ok) throw new FreezeError(result.refusal.message);
  return { versionId: result.versionId, versionNumber: result.versionNumber };
}

/** The document can't be frozen as it is (empty, or the publish was refused). */
export class FreezeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FreezeError';
  }
}
