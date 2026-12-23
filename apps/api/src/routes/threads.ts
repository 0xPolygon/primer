import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import { createHash } from 'node:crypto';

import type { CommentDTO, Provenance, ThreadDTO, ThreadsListResponse } from '@polygonlabs/primer-api-types';

import { CreateThreadRequest, MAX_COMMENT_BODY_LENGTH } from '@polygonlabs/primer-api-types';

import type { AppVariables, AppDeps } from '../app.ts';
import type { Visibility } from '../lib/permissions.ts';
import type { Refusal } from '../lib/validate.ts';

import { effectiveRole, canRead, canComment } from '../lib/permissions.ts';
import { viaDTO } from '../lib/provenance.ts';
import { createThread } from '../lib/threads.ts';
import { validateJsonBody } from '../lib/validate.ts';
import { logger } from '../logger.ts';
import { mentionsRefusal, validateAndCleanMentions } from '../notifications/mentions.ts';

async function loadDocContextForVersion(
  threads: Database['threads'],
  versionId: string,
): Promise<
  | { ok: false }
  | { ok: true; docId: string; uploaderId: string; visibility: Visibility }
> {
  const r = await threads.findDocumentAccessByVersionId({ versionId });
  if (!r) return { ok: false };
  if (r.deletedAt !== null) return { ok: false };
  return { ok: true, docId: r.documentId, uploaderId: r.uploaderId, visibility: r.visibility };
}

async function loadDocContextForThread(
  threads: Database['threads'],
  threadId: string,
): Promise<
  | { ok: false }
  | { ok: true; docId: string; uploaderId: string; visibility: Visibility }
> {
  const r = await threads.findDocumentAccess({ threadId });
  if (!r) return { ok: false };
  if (r.deletedAt !== null) return { ok: false };
  return { ok: true, docId: r.documentId, uploaderId: r.uploaderId, visibility: r.visibility };
}

interface ThreadRow {
  id: string;
  versionId: string;
  anchor: unknown;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolvedByDisplayName: string | null;
  resolvedVia: Provenance | null;
  createdAt: Date;
}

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

function threadToDTO(row: ThreadRow, threadComments: CommentRow[]): ThreadDTO {
  return {
    id: row.id,
    versionId: row.versionId,
    anchor: row.anchor as ThreadDTO['anchor'],
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
    resolvedByDisplayName: row.resolvedByDisplayName,
    resolvedVia: viaDTO(row.resolvedVia),
    createdAt: row.createdAt.toISOString(),
    comments: threadComments.map(commentToDTO),
  };
}

async function computeVersionEtag(threads: Database['threads'], versionId: string): Promise<string> {
  const stamp = await threads.getVersionCommentStamp({ versionId });
  const maxTsIso = stamp.maxTs.toISOString();
  const hash = createHash('sha256')
    .update(`${maxTsIso}|${stamp.threadCount}|${stamp.commentCount}`)
    .digest('hex')
    .slice(0, 16);
  return `W/"${hash}"`;
}

async function loadThreadDTO(threads: Database['threads'], threadId: string): Promise<ThreadDTO | null> {
  const found = await threads.findWithComments({ threadId });
  if (!found) return null;
  return threadToDTO(found.thread, found.comments);
}

export function registerThreadRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps
): void {
  app.get('/api/versions/:versionId/threads', async (c) => {
    const versionId = c.req.param('versionId');

    const ctx = await loadDocContextForVersion(deps.db.threads, versionId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const currentEtag = await computeVersionEtag(deps.db.threads, versionId);
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch && ifNoneMatch === currentEtag) {
      return new Response(null, {
        status: 304,
        headers: { etag: currentEtag },
      });
    }

    const { threads: threadRows, comments: commentRows } = await deps.db.threads.listWithComments({ versionId });

    const commentsByThread = new Map<string, CommentRow[]>();
    for (const cr of commentRows) {
      const list = commentsByThread.get(cr.threadId);
      if (list) list.push(cr);
      else commentsByThread.set(cr.threadId, [cr]);
    }

    const body: ThreadsListResponse = {
      threads: threadRows.map((t) => threadToDTO(t, commentsByThread.get(t.id) ?? [])),
      asOf: new Date().toISOString(),
    };

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        etag: currentEtag,
      },
    });
  });

  app.post('/api/versions/:versionId/threads', async (c) => {
    const versionId = c.req.param('versionId');

    const ctx = await loadDocContextForVersion(deps.db.threads, versionId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canComment(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    // The anchor is checked before the body, and the body before mentions, so
    // an anchor problem (or a body that is not an object at all) answers
    // invalid_anchor whatever else is wrong.
    const parsed = await validateJsonBody(c, {
      schema: CreateThreadRequest,
      malformed: { status: 400, body: { error: 'invalid_body', message: 'JSON parse failed' } },
      invalid: (error) => {
        if (error.issues.some((issue) => issue.path.length === 0 || issue.path[0] === 'anchor')) {
          return {
            status: 400,
            body: { error: 'invalid_anchor', message: 'Anchor must be a TextRangeAnchor or ElementPathAnchor.' }
          };
        }
        const invalidBody: Refusal = {
          status: 400,
          body: { error: 'invalid_body', message: `Body must be 1–${MAX_COMMENT_BODY_LENGTH} chars after trim.` }
        };
        if (error.issues.some((issue) => issue.path[0] === 'body')) return invalidBody;
        return mentionsRefusal(error) ?? invalidBody;
      }
    });
    if (!parsed.ok) return parsed.response;
    const { anchor, body, mentions: rawMentions } = parsed.data;

    // Reject posting to a non-latest version, and fetch doc/version context for notifier.
    const latestRow = await deps.db.threads.findPostingContext({ versionId });

    if (!latestRow) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (latestRow.versionNumber !== latestRow.latestVersionNumber) {
      return c.json({ error: 'not_latest_version', message: 'Cannot post to a non-latest version.' }, 409);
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

    const insertedAt = new Date();

    const created = await createThread(deps.db.threads, user, {
      documentId: ctx.docId,
      versionId,
      anchor,
      body,
      mentions: cleanedMentions,
    });
    if (!created) return c.json({ error: 'internal' }, 500);
    const { threadId, commentId } = created;

    void deps.notifier
      .notifyComment({
        doc: { id: latestRow.documentId, title: latestRow.documentTitle },
        version: { id: latestRow.versionId, versionNumber: latestRow.versionNumber },
        thread: { id: threadId },
        comment: { id: commentId, body, createdAt: insertedAt },
        mentionedUserIds: cleanedMentions,
        participantUserIds: [],
        uploaderUserId: latestRow.uploaderId,
        actorUserId: user.id,
      })
      .catch((err) => logger.error({ err, commentId }, 'notifier failed'));

    const dto = await loadThreadDTO(deps.db.threads, threadId);
    if (!dto) return c.json({ error: 'internal' }, 500);
    return c.json({ ...dto, commentId }, 201);
  });

  app.post('/api/threads/:threadId/resolve', async (c) => {
    const threadId = c.req.param('threadId');

    const ctx = await loadDocContextForThread(deps.db.threads, threadId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const authz = await authorizeThreadMutation(deps.db.threads, threadId, user.id);
    if (authz === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (authz === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    await deps.db.threads.resolve({ threadId, documentId: ctx.docId, resolvedAt: new Date(), author: user });
    const dto = await loadThreadDTO(deps.db.threads, threadId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    return c.json(dto, 200);
  });

  app.post('/api/threads/:threadId/reopen', async (c) => {
    const threadId = c.req.param('threadId');

    const ctx = await loadDocContextForThread(deps.db.threads, threadId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const collabRole = await deps.db.collaborators.loadCollaboratorRole({ documentId: ctx.docId, userId: user.id });
    const eff = effectiveRole(ctx, user.id, collabRole);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const authz = await authorizeThreadMutation(deps.db.threads, threadId, user.id);
    if (authz === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (authz === 'forbidden') return c.json({ error: 'forbidden' }, 403);

    await deps.db.threads.reopen({ threadId, documentId: ctx.docId, author: user });
    const dto = await loadThreadDTO(deps.db.threads, threadId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    return c.json(dto, 200);
  });
}

/**
 * Resolve/reopen are permitted for either the document uploader or the
 * thread's first-comment author (the thread starter).
 */
async function authorizeThreadMutation(
  threads: Database['threads'],
  threadId: string,
  userId: string
): Promise<'ok' | 'not_found' | 'forbidden'> {
  const row = await threads.findMutationAuthority({ threadId });

  if (!row) return 'not_found';
  if (row.uploaderId === userId) return 'ok';
  if (row.firstAuthorId !== null && row.firstAuthorId === userId) return 'ok';
  return 'forbidden';
}
