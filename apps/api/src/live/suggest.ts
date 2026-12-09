import { randomUUID } from 'node:crypto';
import * as Y from '@y/y';
import type { AuthUser } from '../app.ts';
import { liveDocAccess } from './access.ts';
import { getDocState, patchDoc, SUGGESTION_BRANCH } from './hub-client.ts';
import { checkDocBytes, withTransformSlot } from './limits.ts';
import { attributionFor, failure, pageRefusal, type Outcome } from './service.ts';
import { applyOps, MAX_OPS, type LiveOp } from './ops.ts';
import { editLiveDoc } from './transform.ts';

// Suggestions on live documents. One shared y/hub branch, `suggestions`, holds
// every suggestion of a document: a copy of main (same Yjs ids) in which people
// and agents write their proposals. BlockNote renders the difference between
// the two and accepts a suggestion by applying it to main from the accepter's
// editor, so main only ever changes by an editor's own hand.

/** The "who" behind the branch's copy of main: Primer itself, never shown. */
const FORK_ACTOR = { actorId: 'primer', via: { kind: 'system', authId: null, label: null, agent: null } } as const;

/**
 * Brings what main gained since the branch last looked into the branch, so
 * agent ops resolve against the document people see. A branch nobody wrote to
 * starts as a copy of main. Idempotent: the same Yjs structs merge to
 * themselves, so two syncs racing (or a browser doing the same) are harmless.
 */
export async function syncSuggestionBranch(documentId: string): Promise<void> {
  await withTransformSlot(async () => {
    const [main, branch] = await Promise.all([getDocState(documentId), getDocState(documentId, SUGGESTION_BRANCH)]);
    checkDocBytes(main);
    checkDocBytes(branch);
    const mainDoc = new Y.Doc();
    try {
      Y.applyUpdate(mainDoc, main);
      const missing = Y.encodeStateAsUpdate(mainDoc, Y.encodeStateVectorFromUpdate(branch));
      // An update with no structs and no deletes is two bytes: nothing to carry over.
      if (missing.length > 2) await patchDoc(documentId, missing, FORK_ACTOR, SUGGESTION_BRANCH);
    } finally {
      mainDoc.destroy();
    }
  });
}

/**
 * An agent's proposal: the same ops as primer_apply_ops, written into the
 * suggestion branch under a fresh run id, attributed to the agent. Main is not
 * touched; an editor accepts or rejects the change in the document.
 */
export async function suggestLive(
  documentId: string,
  user: AuthUser,
  ops: unknown,
  tab?: string,
): Promise<Outcome<{ documentId: string; runId: string; changed: boolean; created: string[] }>> {
  // Suggesting is commenting: anyone who can read the document may.
  const access = await liveDocAccess(documentId, user, false);
  if (!access.ok) return access;
  if (access.format === 'html') return pageRefusal();
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS) {
    return { ok: false, code: 'bad_request', message: `ops must be a list of 1-${MAX_OPS} ops`, fix: 'Send between 1 and 200 ops.' };
  }
  const runId = randomUUID();
  let created: string[] = [];
  try {
    await syncSuggestionBranch(documentId);
    const result = await editLiveDoc(
      documentId,
      attributionFor(user, runId),
      async (before) => {
        const out = await applyOps(before, ops as LiveOp[]);
        created = out.created;
        return out.doc;
      },
      { branch: SUGGESTION_BRANCH, tab },
    );
    return { ok: true, value: { documentId, runId, changed: result !== null, created } };
  } catch (err) {
    return failure(err);
  }
}
