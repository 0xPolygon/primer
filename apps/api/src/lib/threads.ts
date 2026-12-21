import type { Database } from '@primer/db';

import { v7 as uuidv7 } from 'uuid';

import type { AnchorData } from '@polygonlabs/primer-api-types';

import type { AuthUser } from '../app.ts';

export interface NewThread {
  documentId: string;
  versionId: string;
  anchor: AnchorData;
  body: string;
  mentions: string[];
  /** Place the thread only while `versionId` is still the document's newest
   *  version, checked in the same transaction as the insert. A caller that
   *  chose the version from a read made earlier (the MCP tool) needs this;
   *  one that was handed the version by its client does not. */
  onlyIfLatest?: boolean;
}

/** The one place a thread and its opening comment are written, so the REST
 *  route and the MCP tool leave the same `thread-created` record (ids and the
 *  anchor's kind, never the text) and the same `via` on the comment.
 *  Returns null, writing nothing, when `onlyIfLatest` finds a newer version. */
export async function createThread(
  threads: Database['threads'],
  user: AuthUser,
  { documentId, versionId, anchor, body, mentions, onlyIfLatest }: NewThread,
): Promise<{ threadId: string; commentId: string } | null> {
  const threadId = uuidv7();
  const commentId = uuidv7();
  const outcome = await threads.createThread({
    threadId,
    commentId,
    documentId,
    versionId,
    anchor,
    body,
    mentions,
    onlyIfLatest: onlyIfLatest === true,
    author: user,
  });
  return outcome === 'ok' ? { threadId, commentId } : null;
}
