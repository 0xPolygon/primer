import { randomUUID } from 'node:crypto';
import type { AuthUser } from '../app.ts';
import { logger } from '../logger.ts';
import { addTab, deleteTab, MAIN_TAB, readTabs, renameTab, type Tab } from '@primer/blocks';
import { actorLabel, isOwnAct } from '../lib/provenance.ts';
import { liveDocAccess, type LiveFailure } from './access.ts';
import { docToPm } from './editor.ts';
import type { HubAttribution } from './hub-client.ts';
import { HubUnavailableError, rollbackRun } from './hub-client.ts';
import { LiveLimitError } from './limits.ts';
import { applyOps, MAX_OPS, OpsError, type LiveOp } from './ops.ts';
import { readBlocksDTO, type LiveBlockDTO, type ReadFormat } from './read.ts';
import { exportText } from './export.ts';
import { indexLiveText } from './search.ts';
import { assertTab, editLiveDoc, editLiveTabs, TabNotFoundError, withLiveDoc } from './transform.ts';

export type Failure = LiveFailure & { fix?: string };
export type Outcome<T> = { ok: true; value: T } | Failure;

type Caller = AuthUser;

/**
 * The attribution a Primer-made edit carries, from the caller's provenance:
 * the person's own act is `human`, anything else (an agent's key or grant) is
 * `ai`. `auth` names the authorization (its id; `session` for a browser) and
 * `label` is how the author is shown. The server (never the caller) assigns
 * the run.
 */
export function attributionFor(user: Caller, runId?: string): HubAttribution {
  return {
    source: isOwnAct(user.via) ? 'human' : 'ai',
    actorId: user.id,
    ...(runId ? { runId } : {}),
    auth: user.via.authId ?? user.via.kind,
    label: actorLabel(user.displayName, user.via),
  };
}

export function failure(err: unknown): Failure {
  if (err instanceof LiveLimitError) return { ok: false, code: 'rate_limited', message: err.message };
  if (err instanceof TabNotFoundError) return { ok: false, code: 'bad_request', message: err.message, fix: 'Read the document with primer_get_live_doc: its tabs list the ids you can use.' };
  if (err instanceof HubUnavailableError) return { ok: false, code: 'rate_limited', message: 'The live document service did not answer.', fix: 'Read the document again before retrying: an edit sent just now may already be applied.' };
  if (err instanceof OpsError) return { ok: false, code: 'bad_request', message: `op ${err.index}: ${err.message}`, fix: err.fix };
  throw err;
}

/**
 * Writes a new live document's first content (its Markdown upload) into its
 * empty y/hub room, attributed to its creator, and returns its text (for the
 * search index, once the document row exists). The document row does not exist
 * yet, so there is no access check: the caller is the publish path.
 */
export async function seedLiveDoc(documentId: string, creator: AuthUser, markdown: string): Promise<string | null> {
  const seeded = await editLiveDoc(documentId, attributionFor(creator), async (before) => (await applyOps(before, [{ op: 'add', position: 'end', blocks: [markdown] }])).doc);
  return seeded ? exportText(seeded.tabs) : null;
}

/** Block tools on a live HTML page: its text is edited per element instead. */
export function pageRefusal(): Failure {
  return {
    ok: false,
    code: 'bad_request',
    message: 'this live document is an HTML page; it has no blocks',
    fix: 'Read its text with primer_get_page_text and change it with primer_set_page_text.',
  };
}

/** Reads a live document's blocks for an agent. */
export async function readLiveDoc(
  documentId: string,
  user: Caller,
  opts: { format: ReadFormat; blockIds?: string[]; limit?: number; tab?: string },
): Promise<Outcome<{ documentId: string; tab: string; tabs: Tab[]; format: ReadFormat; blocks: LiveBlockDTO[]; truncated: boolean }>> {
  const access = await liveDocAccess(documentId, user, false);
  if (!access.ok) return access;
  if (access.format === 'html') return pageRefusal();
  try {
    const tab = opts.tab ?? MAIN_TAB;
    const { blocks, truncated, tabs } = await withLiveDoc(documentId, async ({ ydoc }) => {
      assertTab(ydoc, tab);
      return { ...(await readBlocksDTO(docToPm(ydoc, tab), opts)), tabs: readTabs(ydoc) };
    });
    return { ok: true, value: { documentId, tab, tabs, format: opts.format, blocks, truncated } };
  } catch (err) {
    return failure(err);
  }
}

/**
 * Applies an agent's batch of ops to a live document (all or nothing) and
 * sends the difference to the hub under a fresh run id, so the whole batch
 * can be undone. Concurrent typing merges; there is no revision to pass.
 */
export async function editLive(
  documentId: string,
  user: Caller,
  ops: unknown,
  tab: string = MAIN_TAB,
): Promise<Outcome<{ documentId: string; tab: string; runId: string; changed: boolean; created: string[] }>> {
  const access = await liveDocAccess(documentId, user, true);
  if (!access.ok) return access;
  if (access.format === 'html') return pageRefusal();
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS) {
    return { ok: false, code: 'bad_request', message: `ops must be a list of 1-${MAX_OPS} ops`, fix: 'Send between 1 and 200 ops.' };
  }
  const runId = randomUUID();
  let created: string[] = [];
  try {
    const result = await editLiveDoc(documentId, attributionFor(user, runId), async (before) => {
      const out = await applyOps(before, ops as LiveOp[]);
      created = out.created;
      return out.doc;
    }, { tab });
    if (result) {
      // Search failing never fails an edit that already landed.
      await indexLiveText(documentId, exportText(result.tabs)).catch((err) => logger.warn({ err, documentId }, 'live search index failed'));
    }
    return { ok: true, value: { documentId, tab, runId, changed: result !== null, created } };
  } catch (err) {
    return failure(err);
  }
}

export type TabOp = { op: 'add'; title: string; id?: string } | { op: 'rename'; id: string; title: string } | { op: 'delete'; id: string };
const MAX_TAB_OPS = 50;

/**
 * Adds, renames and deletes the document's tabs for an agent (all or nothing:
 * a bad op refuses the batch). Each tab's blocks are edited with
 * primer_apply_ops' `tab`. Returns the tabs as they now are.
 */
export async function editLiveTabsFor(
  documentId: string,
  user: Caller,
  ops: unknown,
): Promise<Outcome<{ documentId: string; runId: string; tabs: Tab[] }>> {
  const access = await liveDocAccess(documentId, user, true);
  if (!access.ok) return access;
  if (access.format === 'html') return pageRefusal();
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_TAB_OPS) {
    return { ok: false, code: 'bad_request', message: `ops must be a list of 1-${MAX_TAB_OPS} tab ops`, fix: 'Send { op: "add", title } | { op: "rename", id, title } | { op: "delete", id }.' };
  }
  const runId = randomUUID();
  try {
    const tabs = await editLiveTabs(documentId, attributionFor(user, runId), (ydoc) => {
      for (const [index, raw] of (ops as TabOp[]).entries()) {
        const bad = (message: string, fix: string): never => {
          throw new OpsError(index, message, fix);
        };
        const op = raw as Record<string, unknown>;
        const known = (id: unknown) => typeof id === 'string' && readTabs(ydoc).some((t) => t.id === id);
        if (op?.op === 'add') {
          if (typeof op.title !== 'string') bad('A tab needs a title.', 'Send { op: "add", title: "Notes" }.');
          if (!addTab(ydoc, op.title as string, op.id === undefined ? undefined : String(op.id))) bad('The tab was not added: the document is at its tab limit, or the id is taken or invalid.', 'Leave out `id`, or pick an unused one of letters, digits, _ and -.');
        } else if (op?.op === 'rename') {
          if (!known(op.id) || typeof op.title !== 'string') bad(`Tab ${JSON.stringify(op.id)} is not a tab of this document, or the title is missing.`, 'Use a tab id from primer_get_live_doc.');
          renameTab(ydoc, op.id as string, op.title as string);
        } else if (op?.op === 'delete') {
          if (!known(op.id) || op.id === MAIN_TAB) bad(`Tab ${JSON.stringify(op.id)} is not a tab of this document, or is the first tab, which cannot be deleted.`, 'Use the id of a tab other than the first.');
          deleteTab(ydoc, op.id as string);
        } else {
          bad(`Unknown tab op ${JSON.stringify(op?.op)}.`, 'Use add, rename or delete.');
        }
      }
    });
    return { ok: true, value: { documentId, runId, tabs } };
  } catch (err) {
    return failure(err);
  }
}

/** Whether run undo is switched on (until the hub's rollback is proven to keep later human edits). */
export function runUndoEnabled(): boolean {
  return process.env.LIVE_RUN_UNDO === '1';
}

/** Undoes one run: the hub rolls back only the inserts that run made. */
export async function undoLiveRun(documentId: string, user: Caller, runId: string): Promise<Outcome<{ documentId: string; runId: string }>> {
  if (!runUndoEnabled()) return { ok: false, code: 'bad_request', message: 'undoing a run is not enabled on this server' };
  const access = await liveDocAccess(documentId, user, true);
  if (!access.ok) return access;
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return { ok: false, code: 'bad_request', message: 'runId is the id primer_apply_ops returned' };
  try {
    await rollbackRun(documentId, runId);
  } catch (err) {
    return failure(err);
  }
  return { ok: true, value: { documentId, runId } };
}
