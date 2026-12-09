// The one publish path. REST (`POST /api/upload`, `POST
// /api/documents/:docId/versions`) and MCP (`primer_create_document`,
// `primer_add_version`) are thin adapters over `publishDocument`, so the two
// can't drift.
//
// Every publish keeps the uploaded bytes verbatim (`v1/<versionId>.orig`)
// next to the rendered HTML. The new version number and the optional
// `baseVersionNumber` check run inside the transaction, after locking the
// document row, so two publishes on the same base can't both win.
//
// The version row, the carried threads, the write record
// (`primer.document-created` or `primer.version-added`) and
// `primer.version.published` commit together. Carried placements emit no event of their own: they are part of
// the version, and a reader that sees version.published lists the new
// version's threads.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { DocumentMode, PublishFormat, Refusal } from '@polygonlabs/primer-api-types';
import type { AuthUser } from '../app.ts';
import { db } from '../db/client.ts';
import { documents, versions } from '../db/schema.ts';
import type { Storage } from '../storage/types.ts';
import { transformHtml } from '../upload/htmlPipeline.ts';
import { markdownBody, markdownToHtml, textToHtml } from '../upload/markdown.ts';
import { MAX_BYTES } from '../upload/validate.ts';
import { transactionWithRecord } from './events.ts';
import { canEdit, canRead, loadEffectiveRole, type Visibility } from './permissions.ts';
import { carryOpenThreads, loadCarryOrigins } from './threadCarry.ts';
import { parseDocumentMode } from './documentMode.ts';
import { deleteDoc, hubConfigured } from '../live/hub-client.ts';
import { seedLiveDoc } from '../live/service.ts';
import { indexLiveText } from '../live/search.ts';
import { logger } from '../logger.ts';

export const MAX_VERSION_NOTE = 500;

export interface PublishInput {
  actor: AuthUser;
  /** Absent: create a new document (needs `title`). Present: add a version. */
  documentId?: string;
  /** A new document's visibility, already resolved by the caller
   *  (resolveCreateVisibility). Defaults to private. */
  visibility?: Visibility;
  title?: string;
  description?: string | null;
  content: Uint8Array;
  filename: string;
  format: PublishFormat;
  versionNote?: string | null;
  /** The version the caller read. When set and the document has moved on,
   *  the publish is refused with `stale_base`. */
  baseVersionNumber?: number;
  /** New documents only: the mode the caller asked for, unparsed
   *  (`parseDocumentMode`). Fixed at creation. */
  mode?: unknown;
  /** A live document's frozen export (live/freeze.ts), the only version a
   *  live document gains after its first: its threads stay on version 1. */
  liveExport?: true;
}

export type PublishResult =
  | { ok: true; documentId: string; versionId: string; versionNumber: number }
  | { ok: false; status: 400 | 403 | 404 | 409; refusal: Refusal };

/** `details.error` keeps the REST error code clients already branch on. */
function refuse(
  status: 400 | 403 | 404 | 409,
  code: Refusal['code'],
  message: string,
  fix: string,
  restError: string = code,
): PublishResult {
  return { ok: false, status, refusal: { code, message, fix, details: { error: restError } } };
}

class StaleBase extends Error {
  constructor(readonly latest: number) {
    super('stale base');
  }
}

function render(format: PublishFormat, text: string): { ok: true; html: string } | { ok: false; message: string } {
  if (format === 'html') {
    const t = transformHtml(text);
    return t.ok ? { ok: true, html: t.html } : { ok: false, message: t.message };
  }
  let prepared: { html: string; bodyIsEmpty: boolean };
  try {
    prepared = format === 'markdown' ? markdownToHtml(text) : textToHtml(text);
  } catch (err) {
    return { ok: false, message: `Markdown conversion failed: ${(err as Error).message}` };
  }
  if (prepared.bodyIsEmpty) return { ok: false, message: 'Document body is empty.' };
  // Primer authored this HTML, so the parent app owns its theme.
  const t = transformHtml(prepared.html, { themeManaged: true });
  return t.ok ? { ok: true, html: t.html } : { ok: false, message: t.message };
}

export async function publishDocument(storage: Storage, input: PublishInput): Promise<PublishResult> {
  const { actor, documentId: existingId } = input;

  if (input.content.byteLength > MAX_BYTES) {
    return refuse(400, 'bad_request', `File exceeds the ${MAX_BYTES}-byte limit.`, 'Publish a smaller file.', 'too_large');
  }

  let title: string | undefined;
  let description: string | null = null;
  let mode: DocumentMode = 'immutable';
  if (existingId === undefined) {
    const parsed = parseDocumentMode(input.mode, input.format, hubConfigured());
    if (!parsed.ok) return refuse(400, 'bad_request', parsed.message, "Pass mode 'immutable', or publish Markdown.", 'validation_failed');
    mode = parsed.mode;
    title = (input.title ?? '').trim();
    if (title.length === 0) {
      return refuse(400, 'bad_request', 'Title is required.', 'Pass a non-empty title.', 'missing_title');
    }
    // The REST upload caps the title and description (upload/validate.ts); MCP never has.
    description = input.description?.trim() || null;
  } else {
    const [doc] = await db
      .select({ uploaderId: documents.uploaderId, visibility: documents.visibility, deletedAt: documents.deletedAt, mode: documents.mode })
      .from(documents)
      .where(eq(documents.id, existingId));
    const notFound = refuse(404, 'not_found', 'Document not found.', 'Check the document id, or create a new document.');
    if (!doc || doc.deletedAt !== null) return notFound;
    const eff = await loadEffectiveRole({ id: existingId, uploaderId: doc.uploaderId, visibility: doc.visibility as Visibility }, actor);
    if (!canRead(doc.visibility as Visibility, eff)) return notFound;
    if (!canEdit(eff)) {
      return refuse(403, 'forbidden', 'Only the document owner or an editor can add versions.', 'Ask the owner for editor access, or leave a comment instead.');
    }
    if ((doc.mode === 'live') !== (input.liveExport === true)) {
      return refuse(
        409,
        'bad_request',
        'This is a live document: it is edited in place, not by uploading versions.',
        'Edit it with primer_apply_ops (read it with primer_get_live_doc), or in the browser.',
        'live_document',
      );
    }
  }

  const versionNote = input.versionNote?.trim() || null;
  if (versionNote !== null && versionNote.length > MAX_VERSION_NOTE) {
    return refuse(400, 'bad_request', `versionNote must be ≤${MAX_VERSION_NOTE} chars.`, 'Shorten the version note.', 'invalid_body');
  }

  const rendered = render(input.format, new TextDecoder('utf-8').decode(input.content));
  if (!rendered.ok) return refuse(400, 'bad_request', rendered.message, 'Fix the content and publish again.', 'parse_failed');

  const documentId = existingId ?? uuidv7();
  const versionId = uuidv7();
  const storageKey = `v1/${versionId}.html`;
  const originalKey = `v1/${versionId}.orig`;
  const htmlBytes = new TextEncoder().encode(rendered.html);
  const origins = existingId === undefined ? new Map() : await loadCarryOrigins(storage, documentId);

  const cleanup = async () => {
    for (const key of [storageKey, originalKey]) {
      try { await storage.delete(key); } catch {}
    }
    if (mode === 'live') {
      await deleteDoc(documentId).catch((e) => logger.warn({ err: e, documentId }, 'publish: live room cleanup failed'));
    }
  };
  let seeded: Awaited<ReturnType<typeof seedLiveDoc>> = null;
  try {
    // A new live document starts with the upload's body as its content,
    // written into its (empty) y/hub room as its creator before Primer
    // records the document; the upload itself is kept as version 1.
    if (mode === 'live') seeded = await seedLiveDoc(documentId, actor, markdownBody(new TextDecoder('utf-8').decode(input.content)));
    await storage.put(storageKey, htmlBytes);
    await storage.put(originalKey, input.content);
  } catch (e) {
    await cleanup();
    throw e;
  }

  let versionNumber: number;
  try {
    versionNumber = await transactionWithRecord(actor, async (tx, record) => {
      let next = 1;
      if (existingId === undefined) {
        await tx.insert(documents).values({
          id: documentId,
          title: title!,
          description,
          uploaderId: actor.id,
          mode,
          visibility: input.visibility ?? 'private',
        });
      } else {
        // NO KEY UPDATE still serialises version allocation but does not conflict with the KEY SHARE
        // an events writer takes (FK check) while holding the events lock.
        await tx.execute(sql`SELECT id FROM documents WHERE id = ${documentId} FOR NO KEY UPDATE`);
        const [row] = (await tx.execute(sql`
          SELECT COALESCE(MAX(version_number), 0)::int AS latest FROM versions WHERE document_id = ${documentId}
        `)) as unknown as { latest: number }[];
        const latest = row?.latest ?? 0;
        if (input.baseVersionNumber !== undefined && input.baseVersionNumber !== latest) throw new StaleBase(latest);
        next = latest + 1;
      }
      await tx.insert(versions).values({
        id: versionId,
        documentId,
        versionNumber: next,
        storageKey,
        sizeBytes: htmlBytes.byteLength,
        versionNote,
        originalKey,
        sourceFormat: input.format,
      });
      if (existingId !== undefined && !input.liveExport) {
        await carryOpenThreads(tx, storage, { documentId, versionId, html: rendered.html, origins });
      }
      if (existingId === undefined) {
        record({ documentId, versionId, type: 'document-created', payload: { title: title!, visibility: input.visibility ?? 'private' } });
      } else {
        record({ documentId, versionId, type: 'version-added', payload: { versionNumber: next } });
      }
      record({
        documentId,
        versionId,
        type: 'version.published',
        payload: { document_id: documentId, version_id: versionId, number: next, author_id: actor.id },
      });
      return next;
    });
  } catch (err) {
    await cleanup();
    if (err instanceof StaleBase) {
      return refuse(
        409,
        'stale_base',
        `The document is at version ${err.latest}, not ${input.baseVersionNumber}.`,
        `Read version ${err.latest}, merge your changes into it, and publish again with baseVersionNumber ${err.latest}.`,
      );
    }
    throw err;
  }

  // The index poller may have passed the seed before the row existed: index it now.
  if (seeded) await indexLiveText(documentId, seeded, { ifAbsent: true }).catch((err) => logger.warn({ err, documentId }, 'publish: live search index failed'));
  return { ok: true, documentId, versionId, versionNumber };
}
