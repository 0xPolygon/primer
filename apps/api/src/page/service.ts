import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq } from 'drizzle-orm';
import * as Y from '@y/y';
import { db } from '../db/client.ts';
import { versions } from '../db/schema.ts';
import type { AuthUser } from '../app.ts';
import { liveDocAccess } from '../live/access.ts';
import { patchDoc, type HubAttribution } from '../live/hub-client.ts';
import { checkEditResult } from '../live/limits.ts';
import { attributionFor, failure, type Outcome } from '../live/service.ts';
import { withLiveDoc } from '../live/transform.ts';
import { indexLiveText, pageSearchText } from '../live/search.ts';
import { logger } from '../logger.ts';
import type { Storage } from '../storage/types.ts';
import { MAX_PID_TEXT, readPageTexts, writePageText } from './pageText.ts';
import { splicePage } from './splice.ts';
import { readPids, type PidInfo } from './stamp.ts';

// A live HTML page (documents.mode 'live', format 'html'): its base is its
// latest uploaded version (stamped and sanitized; frozen exports never
// count), and the text people and agents edit lives in the y/hub document
// (pageText.ts). Every pid, span and text here is read from those stored
// bytes, so the skip rules (stamp.ts) are applied to exactly what the
// browser parses. A new upload is stamped carrying the previous base's pids
// (stamp.ts PidCarry), so people's text and comments stay on every element
// the upload kept.

type Caller = AuthUser;

export type PageSource = { versionId: string; versionNumber: number; storageKey: string; originalKey: string | null; html: string; pids: PidInfo[] };

/** The page's base: its latest version that is not a frozen export, with its pids. */
export async function loadPageSource(storage: Storage, documentId: string): Promise<PageSource | null> {
  const [base] = await db
    .select({ id: versions.id, versionNumber: versions.versionNumber, storageKey: versions.storageKey, originalKey: versions.originalKey })
    .from(versions)
    .where(and(eq(versions.documentId, documentId), eq(versions.liveExport, false)))
    .orderBy(desc(versions.versionNumber))
    .limit(1);
  if (!base) return null;
  const html = await new Response(await storage.get(base.storageKey)).text();
  return { versionId: base.id, versionNumber: base.versionNumber, storageKey: base.storageKey, originalKey: base.originalKey, html, pids: readPids(html) };
}

/** Version 1 of a live document: where its threads live (routes/threads.ts). */
export async function firstVersionId(documentId: string): Promise<string | null> {
  const [first] = await db
    .select({ id: versions.id })
    .from(versions)
    .where(eq(versions.documentId, documentId))
    .orderBy(asc(versions.versionNumber))
    .limit(1);
  return first?.id ?? null;
}

/** Every pid that has ever held text in the page's live document (a dropped one keeps an empty entry). */
export async function pageTextPids(documentId: string): Promise<string[]> {
  return withLiveDoc(documentId, async ({ ydoc }) => [...readPageTexts(ydoc).keys()]);
}

/**
 * Writes a new page base's text into the live document, as `by`: every pid
 * the previous base lacked gets its text node (holding its stamped text, so
 * people's first edits and comment anchors land in nodes that already
 * exist), and a kept pid whose uploaded text changed takes the upload's
 * text. A pid carried with its text unchanged keeps whatever people made of
 * it, and a pid the new base dropped loses its text (its comments are
 * orphaned, as when their text is deleted) but keeps its entry, reserved. `previous` is empty for a new
 * page. Throws when the hub can't be written: the publish then fails and
 * nothing is recorded. Returns the page's text, for the search index.
 */
export async function writePageBase(documentId: string, html: string, previous: PidInfo[], by: HubAttribution): Promise<string> {
  const before = new Map(previous.map((p) => [p.pid, p.text]));
  return withLiveDoc(documentId, async ({ ydoc, state }) => {
    const sv = Y.encodeStateVector(ydoc);
    const pids = readPids(html);
    const kept = new Set(pids.map((p) => p.pid));
    ydoc.transact(() => {
      // A dropped pid keeps its (now empty) entry, so it stays reserved: a later
      // element never inherits its comments or an agent's stale pid.
      for (const pid of readPageTexts(ydoc).keys()) if (!kept.has(pid)) writePageText(ydoc, pid, '', null);
      for (const p of pids) {
        if (before.get(p.pid) === p.text) continue;
        writePageText(ydoc, p.pid, p.text, null);
      }
    });
    const update = Y.encodeStateAsUpdate(ydoc, sv);
    // An update with no structs and no deletes is two bytes: nothing to send.
    if (update.length > 2) {
      checkEditResult(state, update);
      await patchDoc(documentId, update, by);
    }
    return pageSearchText(ydoc);
  });
}

async function pageAccess(documentId: string, user: Caller, write: boolean) {
  const access = await liveDocAccess(documentId, user, write);
  if (!access.ok) return access;
  if (access.format !== 'html') {
    return {
      ok: false as const,
      code: 'bad_request' as const,
      message: 'this live document is not an HTML page',
      fix: 'Use primer_get_live_doc and primer_apply_ops for block documents.',
    };
  }
  return access;
}

/**
 * The page as it reads now, for a frozen export: the base's stamped upload
 * (its original, before sanitizing) with the current text spliced in,
 * escaped. The publish path sanitizes it like any upload.
 */
export async function renderLivePage(storage: Storage, documentId: string): Promise<string> {
  const source = await loadPageSource(storage, documentId);
  if (!source?.originalKey) throw new Error(`live page ${documentId} has no base version`);
  const original = await new Response(await storage.get(source.originalKey)).text();
  const texts = await withLiveDoc(documentId, async ({ ydoc }) => readPageTexts(ydoc));
  return splicePage(original, texts);
}

/** An agent's read: every pid of the page with its tag and current text. */
export async function readLivePage(
  storage: Storage,
  documentId: string,
  user: Caller,
): Promise<Outcome<{ documentId: string; pids: { pid: string; tag: string; text: string }[] }>> {
  const access = await pageAccess(documentId, user, false);
  if (!access.ok) return access;
  const source = await loadPageSource(storage, documentId);
  if (!source) return { ok: false, code: 'not_found', message: 'document not found' };
  try {
    const texts = await withLiveDoc(documentId, async ({ ydoc }) => readPageTexts(ydoc));
    return {
      ok: true,
      value: { documentId, pids: source.pids.map((p) => ({ pid: p.pid, tag: p.tag, text: texts.get(p.pid) ?? p.text })) },
    };
  } catch (err) {
    return failure(err);
  }
}

/**
 * Sets the text of one or more pids, as one agent run. Each text merges with
 * what people are typing in the same element (only the changed middle is
 * written). Unknown pids refuse the whole call.
 */
export async function setLivePageText(
  storage: Storage,
  documentId: string,
  user: Caller,
  texts: unknown,
): Promise<Outcome<{ documentId: string; runId: string; changed: string[] }>> {
  const access = await pageAccess(documentId, user, true);
  if (!access.ok) return access;
  if (typeof texts !== 'object' || texts === null || Array.isArray(texts) || Object.keys(texts).length === 0) {
    return { ok: false, code: 'bad_request', message: 'texts must map at least one pid to its new text', fix: 'Pass { "p1": "New text" }.' };
  }
  const entries = Object.entries(texts as Record<string, unknown>);
  const source = await loadPageSource(storage, documentId);
  if (!source) return { ok: false, code: 'not_found', message: 'document not found' };
  const base = new Map(source.pids.map((p) => [p.pid, p.text]));
  for (const [pid, text] of entries) {
    if (!base.has(pid)) {
      return { ok: false, code: 'bad_request', message: `unknown pid ${JSON.stringify(pid)}`, fix: 'Use the pids primer_get_page_text returns.' };
    }
    if (typeof text !== 'string' || text.length > MAX_PID_TEXT) {
      return { ok: false, code: 'bad_request', message: `text for ${pid} must be a string of at most ${MAX_PID_TEXT} characters` };
    }
  }
  const runId = randomUUID();
  try {
    const changed = await withLiveDoc(documentId, async ({ ydoc, state }) => {
      const before = Y.encodeStateVector(ydoc);
      const done: string[] = [];
      ydoc.transact(() => {
        for (const [pid, text] of entries) if (writePageText(ydoc, pid, text as string, base.get(pid)!)) done.push(pid);
      });
      if (done.length > 0) {
        const update = Y.encodeStateAsUpdate(ydoc, before);
        checkEditResult(state, update);
        await patchDoc(documentId, update, attributionFor(user, runId));
        // Search failing never fails an edit that already landed.
        await indexLiveText(documentId, pageSearchText(ydoc)).catch((err) => logger.warn({ err, documentId }, 'live search index failed'));
      }
      return done;
    });
    return { ok: true, value: { documentId, runId, changed } };
  } catch (err) {
    return failure(err);
  }
}
