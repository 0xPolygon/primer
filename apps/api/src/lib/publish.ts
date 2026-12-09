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
import { notifyEventsCommitted, runWithRecord, transactionWithRecord, type RecordChange, type Touched } from './events.ts';
import { canEdit, canRead, loadEffectiveRole, type Visibility } from './permissions.ts';
import { carryOpenThreads, loadCarryOrigins, type Tx } from './threadCarry.ts';
import { parseDocumentMode } from './documentMode.ts';
import { deleteDoc, hubConfigured } from '../live/hub-client.ts';
import { attributionFor, seedLiveDoc } from '../live/service.ts';
import { loadPageSource, pageTextPids, writePageBase } from '../page/service.ts';
import { stampOrRefuse, type PidInfo } from '../page/stamp.ts';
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
  /** New documents only: an omitted `mode` is live when the server runs live
   *  documents (hosted MCP). Otherwise it is immutable. */
  liveByDefault?: boolean;
  /** A live document's frozen export (live/freeze.ts). Besides these, a live
   *  document gains later versions only as a live HTML page's new base
   *  (page/service.ts); its threads stay on version 1 either way. */
  liveExport?: true;
  /** Live exports only: rewrites the HTML a Markdown export renders to,
   *  before it is sanitized (frozen widget drawings, live/frozenBlocks.ts). */
  decorate?: (html: string) => string;
}

export type PublishResult =
  | { ok: true; documentId: string; versionId: string; versionNumber: number }
  | { ok: false; status: 400 | 403 | 404 | 409 | 503; refusal: Refusal };

/** `details.error` keeps the REST error code clients already branch on. */
function refuse(
  status: 400 | 403 | 404 | 409 | 503,
  code: Refusal['code'],
  message: string,
  fix: string,
  restError: string = code,
): PublishResult {
  return { ok: false, status, refusal: { code, message, fix, details: { error: restError } } };
}

function staleBase(latest: number, base: number | undefined): PublishResult {
  return refuse(
    409,
    'stale_base',
    `The document is at version ${latest}, not ${base}.`,
    `Read version ${latest}, merge your changes into it, and publish again with baseVersionNumber ${latest}.`,
  );
}

/** The lock wait ran out; thrown to roll the transaction back, answered with `busy()`. */
class LockBusy extends Error {}

/** Access was withdrawn while the publish waited for the document row. */
class Refused extends Error {
  constructor(readonly result: PublishResult) {
    super('refused');
  }
}

class StaleBase extends Error {
  constructor(readonly latest: number) {
    super('stale base');
  }
}

function render(
  format: PublishFormat,
  text: string,
  decorate: (html: string) => string = (html) => html,
): { ok: true; html: string } | { ok: false; message: string } {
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
  const t = transformHtml(decorate(prepared.html), { themeManaged: true });
  return t.ok ? { ok: true, html: t.html } : { ok: false, message: t.message };
}

/**
 * A new base for a live HTML page rewrites its text in y/hub before its version
 * row exists, so every version of a live HTML page (a base upload or a frozen
 * export, which advances the version a base check compares) runs one after
 * another: in turn
 * on this pod, and across replicas by a Postgres advisory lock held by the
 * transaction that also writes the version and its events. Every other upload
 * relies on the document row lock alone and never waits here. The lock holds
 * one pool connection, so at most LOCK_SLOTS uploads hold or wait for one; the
 * wait is bounded, and a publish still waiting then is told to retry.
 */
const LOCK_SLOTS = 4;
const LOCK_WAIT_MS = 10_000;

class Semaphore {
  private used = 0;
  private waiters: (() => void)[] = [];
  constructor(private readonly capacity: number) {}
  get idle(): boolean {
    return this.used === 0 && this.waiters.length === 0;
  }
  /** False when `deadline` (epoch ms) passes first. */
  acquire(deadline: number): Promise<boolean> {
    if (this.used < this.capacity) {
      this.used++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(false);
      }, Math.max(0, deadline - Date.now()));
      this.waiters.push(grant);
    });
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.used--;
  }
}

const lockSlots = new Semaphore(LOCK_SLOTS);
const documentTurns = new Map<string, Semaphore>();

const busy = (): PublishResult =>
  refuse(503, 'busy', 'Other uploads to this document are in progress.', 'Wait a few seconds and publish again.');

/** The transaction's session: its writes, and the events to announce once it commits. */
interface LockSession {
  tx: Tx;
  touched: Touched;
}

const isLockTimeout = (e: unknown): boolean => {
  const err = e as { code?: string; cause?: { code?: string } } | null;
  return err?.code === '55P03' || err?.cause?.code === '55P03';
};

export async function publishDocument(storage: Storage, input: PublishInput): Promise<PublishResult> {
  if (input.documentId === undefined) return publishDocumentUnlocked(storage, input);
  // Access is decided before any waiting, and the id Postgres knows the document by
  // (any spelling of a UUID reaches the same row) keys the queue, the lock and y/hub.
  const target = await resolveTarget(input.documentId, input);
  if (!target.ok) return target.result;
  const canonical = { ...input, documentId: target.doc.id };
  if (target.doc.mode !== 'live' || target.doc.format !== 'html') {
    return publishDocumentUnlocked(storage, canonical, target.doc);
  }
  return publishLivePage(storage, canonical);
}

async function publishLivePage(storage: Storage, input: PublishInput): Promise<PublishResult> {
  const id = input.documentId!;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let turn = documentTurns.get(id);
  if (!turn) documentTurns.set(id, (turn = new Semaphore(1)));
  if (!(await turn.acquire(deadline))) return busy();
  try {
    if (!(await lockSlots.acquire(deadline))) return busy();
    try {
      let touched: Touched = [];
      const result = await db.transaction(async (tx) => {
        // The pool may have kept this request waiting for a connection past its deadline.
        if (Date.now() >= deadline) throw new LockBusy();
        try {
          await tx.execute(sql`SELECT set_config('lock_timeout', ${`${Math.max(1, deadline - Date.now())}ms`}, true)`);
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`publish:${id}`}, 0))`);
          await tx.execute(sql`SELECT set_config('lock_timeout', '0', true)`);
        } catch (e) {
          throw isLockTimeout(e) ? new LockBusy() : e;
        }
        const session: LockSession = { tx, touched: [] };
        const r = await publishDocumentUnlocked(storage, input, undefined, session);
        touched = session.touched;
        return r;
      });
      notifyEventsCommitted(touched);
      return result;
    } catch (e) {
      if (e instanceof LockBusy) return busy();
      throw e;
    } finally {
      lockSlots.release();
    }
  } finally {
    turn.release();
    if (turn.idle && documentTurns.get(id) === turn) documentTurns.delete(id);
  }
}

type Target = { id: string; uploaderId: string; visibility: string; mode: string; format: string | null };

/** The document a version is added to, once the caller may add one. */
async function resolveTarget(
  documentId: string,
  input: PublishInput,
  conn: Pick<typeof db, 'select' | 'execute'> = db,
): Promise<{ ok: true; doc: Target } | { ok: false; result: PublishResult }> {
  const [doc] = await conn
    .select({
      id: documents.id,
      uploaderId: documents.uploaderId,
      visibility: documents.visibility,
      deletedAt: documents.deletedAt,
      mode: documents.mode,
      format: documents.format,
    })
    .from(documents)
    .where(eq(documents.id, documentId));
  const notFound = { ok: false as const, result: refuse(404, 'not_found', 'Document not found.', 'Check the document id, or create a new document.') };
  if (!doc || doc.deletedAt !== null) return notFound;
  const eff = await loadEffectiveRole({ id: doc.id, uploaderId: doc.uploaderId, visibility: doc.visibility as Visibility }, input.actor, conn);
  if (!canRead(doc.visibility as Visibility, eff)) return notFound;
  if (!canEdit(eff)) {
    return {
      ok: false,
      result: refuse(403, 'forbidden', 'Only the document owner or an editor can add versions.', 'Ask the owner for editor access, or leave a comment instead.'),
    };
  }
  return { ok: true, doc };
}

async function publishDocumentUnlocked(
  storage: Storage,
  input: PublishInput,
  known?: Target,
  session?: LockSession,
): Promise<PublishResult> {
  const { actor, documentId: existingId } = input;

  if (input.content.byteLength > MAX_BYTES) {
    return refuse(400, 'bad_request', `File exceeds the ${MAX_BYTES}-byte limit.`, 'Publish a smaller file.', 'too_large');
  }

  let title: string | undefined;
  let description: string | null = null;
  let mode: DocumentMode = 'immutable';
  // Set when this publish is a live HTML page's base (new page, or a new
  // upload of one): the previous base's pids, empty for a new page.
  let pagePrevious: PidInfo[] | null = null;
  if (existingId === undefined) {
    const parsed = parseDocumentMode(input.mode, input.format, hubConfigured(), input.liveByDefault);
    if (!parsed.ok) return refuse(400, 'bad_request', parsed.message, "Pass mode 'immutable'.", 'validation_failed');
    mode = parsed.mode;
    if (mode === 'live' && input.format === 'html') pagePrevious = [];
    title = (input.title ?? '').trim();
    if (title.length === 0) {
      return refuse(400, 'bad_request', 'Title is required.', 'Pass a non-empty title.', 'missing_title');
    }
    // The REST upload caps the title and description (upload/validate.ts); MCP never has.
    description = input.description?.trim() || null;
  } else {
    let doc = known;
    if (!doc) {
      const target = await resolveTarget(existingId, input);
      if (!target.ok) return target.result;
      doc = target.doc;
    }
    const livePage = doc.mode === 'live' && doc.format === 'html';
    if (livePage && !input.liveExport) {
      // A new base for a live page: people's text stays on the elements it keeps.
      if (input.format !== 'html') {
        return refuse(409, 'bad_request', 'This is a live HTML page: its new versions are HTML pages.', 'Publish the page as HTML.', 'live_document');
      }
      // Its text in y/hub changes before the version row is written: a stale
      // base is refused before that, not after (the transaction checks again).
      if (input.baseVersionNumber !== undefined) {
        const [row] = (await db.execute(sql`
          SELECT COALESCE(MAX(version_number), 0)::int AS latest FROM versions WHERE document_id = ${existingId}
        `)) as unknown as { latest: number }[];
        if ((row?.latest ?? 0) !== input.baseVersionNumber) return staleBase(row?.latest ?? 0, input.baseVersionNumber);
      }
      pagePrevious = (await loadPageSource(storage, existingId))?.pids ?? [];
    } else if ((doc.mode === 'live') !== (input.liveExport === true)) {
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

  let content = input.content;
  let text = new TextDecoder('utf-8').decode(content);
  if (pagePrevious !== null) {
    // Stamped before sanitizing, so the skip rules see the page as uploaded
    // (page/stamp.ts); the stamped upload is the version's original.
    const reserved = existingId === undefined ? [] : await pageTextPids(existingId);
    const stamped = stampOrRefuse(text, { previous: pagePrevious, reserved });
    if (!stamped.ok) return refuse(400, 'bad_request', stamped.message, "Pass mode 'immutable', or simplify the page.", 'parse_failed');
    text = stamped.html;
    content = new TextEncoder().encode(text);
  }
  const rendered = render(input.format, text, input.liveExport ? input.decorate : undefined);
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
    // Only a room this publish created; an existing page's room stays.
    if (existingId === undefined && mode === 'live') {
      await deleteDoc(documentId).catch((e) => logger.warn({ err: e, documentId }, 'publish: live room cleanup failed'));
    }
  };
  let seeded: Awaited<ReturnType<typeof seedLiveDoc>> = null;
  try {
    // A new live document starts with the upload's body as its content,
    // written into its (empty) y/hub room as its creator before Primer
    // records the document; the upload itself is kept as version 1.
    // A live page's text goes in the same way, per element. A hub that
    // can't be written fails the publish. The blobs go first, so a failed
    // storage write leaves the live text untouched.
    // Under the advisory lock, a lost session means the lock is gone: no more external writes.
    const stillLocked = async () => {
      if (session) await session.tx.execute(sql`SELECT 1`);
    };
    await storage.put(storageKey, htmlBytes);
    await storage.put(originalKey, content);
    await stillLocked();
    if (pagePrevious !== null) {
      const pageText = await writePageBase(documentId, rendered.html, pagePrevious, attributionFor(actor));
      if (existingId === undefined) seeded = pageText;
    }
    else if (mode === 'live') seeded = await seedLiveDoc(documentId, actor, markdownBody(text));
    await stillLocked();
  } catch (e) {
    await cleanup();
    throw e;
  }

  let versionNumber: number;
  const writeVersion = async (tx: Tx, record: RecordChange): Promise<number> => {
      let next = 1;
      if (existingId === undefined) {
        await tx.insert(documents).values({
          id: documentId,
          title: title!,
          description,
          uploaderId: actor.id,
          mode,
          format: input.format,
          visibility: input.visibility ?? 'private',
        });
      } else {
        // NO KEY UPDATE still serialises version allocation but does not conflict with the KEY SHARE
        // an events writer takes (FK check) while holding the events lock.
        await tx.execute(sql`SELECT id FROM documents WHERE id = ${documentId} FOR NO KEY UPDATE`);
        // Access or the document may have changed while this publish waited for the row.
        // Read on this transaction: a second pool connection could deadlock against the lock holders.
        if (!session) {
          const again = await resolveTarget(documentId, input, tx);
          if (!again.ok) throw new Refused(again.result);
        }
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
        liveExport: input.liveExport === true,
      });
      // A live document's threads stay on version 1.
      if (existingId !== undefined && !input.liveExport && pagePrevious === null) {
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
  };
  try {
    if (session) {
      // The lock-owning transaction writes the version, so a lost session fails the write.
      const r = await runWithRecord(session.tx, actor, writeVersion);
      session.touched = r.touched;
      versionNumber = r.value;
    } else {
      versionNumber = await transactionWithRecord(actor, writeVersion);
    }
  } catch (err) {
    await cleanup();
    if (err instanceof Refused) return err.result;
    if (err instanceof StaleBase) return staleBase(err.latest, input.baseVersionNumber);
    throw err;
  }

  // The index poller may have passed the seed before the row existed: index it now.
  if (seeded) await indexLiveText(documentId, seeded, { ifAbsent: true }).catch((err) => logger.warn({ err, documentId }, 'publish: live search index failed'));
  return { ok: true, documentId, versionId, versionNumber };
}
