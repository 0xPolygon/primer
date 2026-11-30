import { randomUUID } from 'node:crypto';
import type { AuthUser } from '../app.ts';
import { logger } from '../logger.ts';
import { liveDocAccess, type LiveFailure } from './access.ts';
import { docToPm } from './editor.ts';
import type { HubAttribution } from './hub-client.ts';
import { rollbackRun } from './hub-client.ts';
import { LiveLimitError } from './limits.ts';
import { applyOps, MAX_OPS, OpsError, type LiveOp } from './ops.ts';
import { readBlocksDTO, type LiveBlockDTO, type ReadFormat } from './read.ts';
import { indexLiveText } from './search.ts';
import { editLiveDoc, withLiveDoc } from './transform.ts';

export type Failure = LiveFailure & { fix?: string };
export type Outcome<T> = { ok: true; value: T } | Failure;

type Caller = AuthUser;

/**
 * The attribution an agent's edit carries. The only place that decides who an
 * edit is "by": every call through the MCP block tools is an agent's, and the
 * server (never the caller) assigns the run.
 */
export function attributionFor(user: Caller, runId: string): HubAttribution {
  return { source: 'ai', actorId: user.id, runId };
}

export function failure(err: unknown): Failure {
  if (err instanceof LiveLimitError) return { ok: false, code: 'rate_limited', message: err.message };
  if (err instanceof OpsError) return { ok: false, code: 'bad_request', message: `op ${err.index}: ${err.message}`, fix: err.fix };
  throw err;
}

/**
 * Writes a new live document's first content (its Markdown upload) into its
 * empty y/hub room, attributed to its creator. The document row does not exist
 * yet, so there is no access check: the caller is the publish path.
 */
export async function seedLiveDoc(documentId: string, creator: AuthUser, markdown: string): Promise<void> {
  const by: HubAttribution = { source: creator.kind === 'agent' ? 'ai' : 'human', actorId: creator.id };
  await editLiveDoc(documentId, by, async (before) => (await applyOps(before, [{ op: 'add', position: 'end', blocks: [markdown] }])).doc);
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
  opts: { format: ReadFormat; blockIds?: string[]; limit?: number },
): Promise<Outcome<{ documentId: string; format: ReadFormat; blocks: LiveBlockDTO[]; truncated: boolean }>> {
  const access = await liveDocAccess(documentId, user, false);
  if (!access.ok) return access;
  if (access.format === 'html') return pageRefusal();
  try {
    const { blocks, truncated } = await withLiveDoc(documentId, async ({ ydoc }) => readBlocksDTO(docToPm(ydoc), opts));
    return { ok: true, value: { documentId, format: opts.format, blocks, truncated } };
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
): Promise<Outcome<{ documentId: string; runId: string; changed: boolean; created: string[] }>> {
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
    });
    if (result) {
      // Search failing never fails an edit that already landed.
      await indexLiveText(documentId, result.after).catch((err) => logger.warn({ err, documentId }, 'live search index failed'));
    }
    return { ok: true, value: { documentId, runId, changed: result !== null, created } };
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
  await rollbackRun(documentId, runId);
  return { ok: true, value: { documentId, runId } };
}
