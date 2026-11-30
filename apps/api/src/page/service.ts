import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import * as Y from '@y/y';
import { db } from '../db/client.ts';
import { versions } from '../db/schema.ts';
import { liveDocAccess } from '../live/docAccess.ts';
import { patchDoc, type HubAttribution } from '../live/hub-client.ts';
import { logger } from '../logger.ts';
import { LiveLimitError } from '../live/limits.ts';
import { attributionFor, type Failure, type Outcome } from '../live/service.ts';
import { withLiveDoc } from '../live/transform.ts';
import type { Storage } from '../storage/types.ts';
import { MAX_PID_TEXT, readPageTexts, writePageText } from './pageText.ts';
import { splicePage } from './splice.ts';
import { readPids, type PidInfo } from './stamp.ts';

// A live HTML page (documents.mode 'live', format 'html'): the stamped,
// sanitized upload is the document's first version and never changes; the
// text people and agents edit lives in the y/hub document (pageText.ts).
// Every pid, span and text here is read from those stored bytes, so the
// skip rules (stamp.ts) are applied to exactly what the browser parses.

type Caller = { id: string };

export type PageSource = { versionId: string; html: string; pids: PidInfo[] };

/** The page's base: its first version's stored HTML, with its pids. */
export async function loadPageSource(storage: Storage, documentId: string): Promise<PageSource | null> {
  const [first] = await db
    .select({ id: versions.id, storageKey: versions.storageKey })
    .from(versions)
    .where(eq(versions.documentId, documentId))
    .orderBy(asc(versions.versionNumber))
    .limit(1);
  if (!first) return null;
  const html = await new Response(await storage.get(first.storageKey)).text();
  return { versionId: first.id, html, pids: readPids(html) };
}

/**
 * Gives every pid of a new page its text node, holding its stamped text, so
 * people's first edits and comment anchors all land in nodes that already
 * exist (two people creating the same pid's node at once would keep only
 * one). Runs once, at creation, before anyone can open the page. A hub that
 * is down or not configured leaves the page unseeded: writers then create a
 * pid's node on their first edit.
 */
export async function seedLivePage(documentId: string, stamped: string, by: HubAttribution): Promise<void> {
  const ydoc = new Y.Doc();
  try {
    for (const p of readPids(stamped)) writePageText(ydoc, p.pid, p.text, null);
    await patchDoc(documentId, Y.encodeStateAsUpdate(ydoc), by);
  } catch (err) {
    logger.warn({ documentId, error: String(err) }, 'live page: seeding page text failed');
  } finally {
    ydoc.destroy();
  }
}

function failure(err: unknown): Failure {
  if (err instanceof LiveLimitError) return { ok: false, code: 'rate_limited', message: err.message };
  throw err;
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

/** The page's HTML as it reads now: the stamped source with the current text spliced in. */
export async function renderLivePage(storage: Storage, documentId: string): Promise<string> {
  const source = await loadPageSource(storage, documentId);
  if (!source) throw new Error(`live page ${documentId} has no source version`);
  const texts = await withLiveDoc(documentId, async ({ ydoc }) => readPageTexts(ydoc));
  return splicePage(source.html, texts, source.pids);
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
    const changed = await withLiveDoc(documentId, async ({ ydoc }) => {
      const before = Y.encodeStateVector(ydoc);
      const done: string[] = [];
      ydoc.transact(() => {
        for (const [pid, text] of entries) if (writePageText(ydoc, pid, text as string, base.get(pid)!)) done.push(pid);
      });
      if (done.length > 0) await patchDoc(documentId, Y.encodeStateAsUpdate(ydoc, before), attributionFor(user, runId));
      return done;
    });
    return { ok: true, value: { documentId, runId, changed } };
  } catch (err) {
    return failure(err);
  }
}
