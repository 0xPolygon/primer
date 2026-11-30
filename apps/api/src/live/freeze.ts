import { eq } from 'drizzle-orm';
import type { AuthUser } from '../app.ts';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { publishDocument } from '../lib/publish.ts';
import { editedLabelsOf } from '../widgets/store.ts';
import { renderLivePage } from '../page/service.ts';
import type { Storage } from '../storage/types.ts';
import { exportMarkdown } from './export.ts';
import { freezeLiveBlocks, placeDrawings } from './frozenBlocks.ts';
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
  let drawings = new Map<string, string>();
  if (page) {
    content = await renderLivePage(storage, documentId);
  } else {
    // Records and widget drawings are frozen as they are now.
    // One snapshot gives both the text and the label edits every widget is drawn with.
    const { live, labels } = await withLiveDoc(documentId, async ({ ydoc }) => ({
      live: await exportMarkdown(docTabs(ydoc)),
      labels: editedLabelsOf(ydoc),
    }));
    ({ markdown: content, drawings } = await freezeLiveBlocks(documentId, live, labels));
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
    decorate: drawings.size > 0 ? (html) => placeDrawings(html, drawings) : undefined,
  });
  if (!result.ok) throw new FreezeError(result.refusal.message, result.status === 503);
  return { versionId: result.versionId, versionNumber: result.versionNumber };
}

/** The document can't be frozen as it is (empty, or the publish was refused). */
export class FreezeError extends Error {
  /** `busy`: other uploads hold the document; the caller may retry. */
  constructor(message: string, readonly busy = false) {
    super(message);
    this.name = 'FreezeError';
  }
}
