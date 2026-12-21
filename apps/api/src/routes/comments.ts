import type { Database } from '@primer/db';
import type { Hono } from 'hono';
import type { z } from 'zod';

import { v7 as uuidv7 } from 'uuid';

import type { CommentDTO, Provenance, ThreadDTO } from '@polygonlabs/primer-api-types';

import { COMMENT_UNDO_WINDOW_MS, CommentBodyRequest, MAX_COMMENT_BODY_LENGTH } from '@polygonlabs/primer-api-types';

import type { AppVariables, AppDeps } from '../app.ts';
import type {Visibility} from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import { effectiveRole, canRead, canComment, mayEditComment } from '../lib/permissions.ts';
import { viaDTO } from '../lib/provenance.ts';
import { validateJsonBody } from '../lib/validate.ts';
import { logger } from '../logger.ts';
import { mentionsRefusal, validateAndCleanMentions } from '../notifications/mentions.ts';

async function loadDocContextForThread(
  threads: Database['threads'],
  threadId: string,
): Promise<
  | { ok: false }
  | { ok: true; docId: string; uploaderId: string; visibility: Visibility }
> {
  const r = await threads.findDocumentAccess({ threadId });
  if (!r || r.deletedAt !== null) return { ok: false };
  return { ok: true, docId: r.documentId, uploaderId: r.uploaderId, visibility: r.visibility };
}

async function loadDocContextForComment(
  comments: Database['comments'],
  commentId: string,
): Promise<
  | { ok: false }
  | { ok: true; docId: string; uploaderId: string; visibility: Visibility }
> {
  const r = await comments.findDocumentAccess({ commentId });
  if (!r || r.deletedAt !== null) return { ok: false };
  return { ok: true, docId: r.documentId, uploaderId: r.uploaderId, visibility: r.visibility };
}

// Both comment writes answer a body that is not JSON, and any body the schema
// refuses (including one that is not an object), with these literals. The body
// is checked before mentions, so only a request whose sole problem is its
// mentions answers invalid_mention.
const MALFORMED: Refusal = { status: 400, body: { error: 'invalid_body', message: 'JSON parse failed' } };
const INVALID_BODY: Refusal = {
  status: 400,
  body: { error: 'invalid_body', message: `Body must be 1–${MAX_COMMENT_BODY_LENGTH} chars after trim.` }
};
const invalidCommentBody = (error: z.ZodError): Refusal =>
  error.issues.some((issue) => issue.path[0] !== 'mentions') ? INVALID_BODY : (mentionsRefusal(error) ?? INVALID_BODY);

interface CommentRow {
  id: string;
  threadId: string;
  authorId: string;
  authorDisplayName: string;
  body: string;
  mentions: string[];
  createdAt: Date;
  updatedAt: Date | null;
  deletedAt: Date | null;
  via: Provenance | null;
}

function commentToDTO(row: CommentRow): CommentDTO {
  const isTombstoned = row.deletedAt !== null;
  return {
    id: row.id,
    threadId: row.threadId,
    authorId: row.authorId,
    authorDisplayName: row.authorDisplayName,
    body: isTombstoned ? '' : row.body,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    mentions: row.mentions,
    via: viaDTO(row.via),
  };
}

/** Re-read one comment as a DTO. Used by the routes that mutate a single
 *  comment (edit / delete / restore) to return the row's settled state. */
async function loadCommentDTO(comments: Database['comments'], commentId: string): Promise<CommentDTO | null> {
  const row = await comments.findWithAuthorById({ commentId });
  return row ? commentToDTO(row) : null;
}

async function loadThreadDTO(threads: Database['threads'], threadId: string): Promise<ThreadDTO | null> {
  const found = await threads.findWithComments({ threadId });
  if (!found) return null;
  const { thread: row, comments: commentRows } = found;

  return {
    id: row.id,
    versionId: row.versionId,
    anchor: row.anchor as ThreadDTO['anchor'],
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
    resolvedByDisplayName: row.resolvedByDisplayName,
    resolvedVia: viaDTO(row.resolvedVia),
    createdAt: row.createdAt.toISOString(),
    comments: commentRows.map(commentToDTO),
  };
}

export function registerCommentRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps
): void {
  app.post('/api/threads/:threadId/comments', async (c) => {
    const threadId = c.req.param('threadId');

    const ctx = await loadDocContextForThread(deps.db.threads, threadId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canComment(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const parsed = await validateJsonBody(c, { schema: CommentBodyRequest, malformed: MALFORMED, invalid: invalidCommentBody });
    if (!parsed.ok) return parsed.response;
    const { body, mentions: rawMentions } = parsed.data;

    // Load thread context (existence check + doc/version info for notifier).
    const threadCtx = await deps.db.threads.findNotificationContext({ threadId });
    if (!threadCtx) {
      return c.json({ error: 'not_found', message: 'thread not found' }, 404);
    }

    // Validate mentions before touching the DB.
    let validated;
    if (rawMentions === undefined || rawMentions.length === 0) {
      validated = { ok: true as const, mentions: [] };
    } else {
      const knownUserIds = new Set(await deps.db.users.listAllIds());
      validated = validateAndCleanMentions(rawMentions, user.id, knownUserIds);
    }
    if (!validated.ok) {
      return c.json({ error: validated.error, message: validated.message }, 400);
    }
    const cleanedMentions = validated.mentions;

    const commentId = uuidv7();
    const insertedAt = new Date();

    // Prior thread participants (only non-deleted comments).
    const priorAuthorIds = await deps.db.comments.listLiveAuthorIds({ threadId });

    const mentionSet = new Set(cleanedMentions);
    const participantUserIds = priorAuthorIds.filter((id) => id !== user.id && !mentionSet.has(id));

    // A reply reopens a resolved thread, and that is recorded like a reopen.
    await deps.db.comments.addReply({
      commentId,
      threadId,
      documentId: threadCtx.documentId,
      body,
      mentions: cleanedMentions,
      author: user,
    });

    void deps.notifier
      .notifyComment({
        doc: { id: threadCtx.documentId, title: threadCtx.documentTitle },
        version: { id: threadCtx.versionId, versionNumber: threadCtx.versionNumber },
        thread: { id: threadId },
        comment: { id: commentId, body, createdAt: insertedAt },
        mentionedUserIds: cleanedMentions,
        participantUserIds,
        uploaderUserId: threadCtx.uploaderId,
        actorUserId: user.id,
      })
      .catch((err) => logger.error({ err, commentId }, 'notifier failed'));

    const dto = await loadThreadDTO(deps.db.threads, threadId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    const newComment = dto.comments.find((cm) => cm.id === commentId);
    if (!newComment) throw new Error(`comment ${commentId} was not found after it was inserted`);
    return c.json({ comment: newComment, thread: dto }, 201);
  });

  app.patch('/api/comments/:commentId', async (c) => {
    const commentId = c.req.param('commentId');

    const ctx = await loadDocContextForComment(deps.db.comments, commentId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const parsed = await validateJsonBody(c, { schema: CommentBodyRequest, malformed: MALFORMED, invalid: invalidCommentBody });
    if (!parsed.ok) return parsed.response;
    const { body, mentions: rawMentions } = parsed.data;

    // Validate mentions before touching the DB.
    let validated;
    if (rawMentions === undefined || rawMentions.length === 0) {
      validated = { ok: true as const, mentions: [] };
    } else {
      const knownUserIds = new Set(await deps.db.users.listAllIds());
      validated = validateAndCleanMentions(rawMentions, user.id, knownUserIds);
    }
    if (!validated.ok) {
      return c.json({ error: validated.error, message: validated.message }, 400);
    }
    const cleanedMentions = validated.mentions;

    const existing = await deps.db.comments.findById({ commentId });
    if (!existing) return c.json({ error: 'not_found' }, 404);
    if (!mayEditComment(user, existing)) return c.json({ error: 'forbidden' }, 403);
    if (existing.deletedAt !== null) return c.json({ error: 'conflict' }, 409);

    // Diff mentions: only newly-added ones trigger a notification.
    const previous = new Set(existing.mentions);
    const newlyAdded = cleanedMentions.filter((id) => !previous.has(id));

    const updatedAt = new Date();
    await deps.db.comments.edit({
      commentId,
      threadId: existing.threadId,
      documentId: ctx.docId,
      body,
      mentions: cleanedMentions,
      updatedAt,
      author: user,
    });

    if (newlyAdded.length > 0) {
      const editCtx = await deps.db.threads.findNotificationContext({ threadId: existing.threadId });

      if (editCtx) {
        void deps.notifier
          .notifyComment({
            doc: { id: editCtx.documentId, title: editCtx.documentTitle },
            version: { id: editCtx.versionId, versionNumber: editCtx.versionNumber },
            thread: { id: existing.threadId },
            comment: { id: commentId, body, createdAt: existing.createdAt },
            mentionedUserIds: newlyAdded,
            participantUserIds: [],   // edits never re-notify participants
            uploaderUserId: null,
            actorUserId: user.id,
          })
          .catch((err) => logger.error({ err, commentId }, 'notifier failed (edit)'));
      }
    }

    const dto = await loadCommentDTO(deps.db.comments, commentId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    return c.json(dto, 200);
  });

  app.delete('/api/comments/:commentId', async (c) => {
    const commentId = c.req.param('commentId');

    const ctx = await loadDocContextForComment(deps.db.comments, commentId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);
    const existing = await deps.db.comments.findById({ commentId });
    if (!existing) return c.json({ error: 'not_found' }, 404);
    if (!mayEditComment(user, existing)) return c.json({ error: 'forbidden' }, 403);
    if (existing.deletedAt === null) {
      await deps.db.comments.softDelete({
        commentId,
        threadId: existing.threadId,
        documentId: ctx.docId,
        at: new Date(),
        author: user,
      });
    }
    const dto = await loadCommentDTO(deps.db.comments, commentId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    return c.json(dto, 200);
  });

  /**
   * Undo a delete. Authorized exactly like DELETE — the comment's own author,
   * and only while the doc is readable to them — but additionally time-boxed:
   * past COMMENT_UNDO_WINDOW_MS the tombstone is permanent, so a comment can't
   * be resurrected into a conversation that has long since moved on.
   *
   * Deliberately idempotent for a comment that is already live, so a
   * double-tapped Undo is not an error.
   */
  app.post('/api/comments/:commentId/restore', async (c) => {
    const commentId = c.req.param('commentId');

    const ctx = await loadDocContextForComment(deps.db.comments, commentId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const existing = await deps.db.comments.findById({ commentId });
    if (!existing) return c.json({ error: 'not_found' }, 404);
    if (!mayEditComment(user, existing)) return c.json({ error: 'forbidden' }, 403);

    if (existing.deletedAt !== null) {
      const elapsedMs = Date.now() - existing.deletedAt.getTime();
      if (elapsedMs > COMMENT_UNDO_WINDOW_MS) {
        return c.json(
          {
            error: 'restore_window_expired',
            message: `A deleted comment can only be restored within ${Math.round(
              COMMENT_UNDO_WINDOW_MS / 60_000,
            )} minutes of deletion.`,
          },
          409,
        );
      }
      await deps.db.comments.restore({ commentId, threadId: existing.threadId, documentId: ctx.docId, author: user });
      logger.info({ commentId, userId: user.id }, 'comment delete undone');
    }

    const dto = await loadCommentDTO(deps.db.comments, commentId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    return c.json(dto, 200);
  });
}
