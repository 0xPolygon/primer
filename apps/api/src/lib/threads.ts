import { desc, eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { AnchorData } from '@polygonlabs/primer-api-types';

import type { AuthUser } from '../app.ts';

import { comments, threads, versions } from '../db/schema.ts';
import { transactionWithRecord } from './events.ts';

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
  user: AuthUser,
  { documentId, versionId, anchor, body, mentions, onlyIfLatest }: NewThread,
): Promise<{ threadId: string; commentId: string } | null> {
  const threadId = uuidv7();
  const commentId = uuidv7();
  return transactionWithRecord(user, async (tx, record) => {
    if (onlyIfLatest) {
      const [current] = await tx
        .select({ id: versions.id })
        .from(versions)
        .where(eq(versions.documentId, documentId))
        .orderBy(desc(versions.versionNumber))
        .limit(1);
      if (current?.id !== versionId) return null;
    }
    await tx.insert(threads).values({ id: threadId, versionId, anchor });
    await tx.insert(comments).values({ id: commentId, threadId, authorId: user.id, body, mentions, via: user.via });
    record({ documentId, versionId, type: 'thread-created', payload: { threadId, commentId, anchor: anchor.type } });
    return { threadId, commentId };
  });
}
