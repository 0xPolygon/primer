import type { Hono } from 'hono';
import { lockDocumentForThreads, placeReopened, type Tx } from '../lib/threadCarry.ts';
import { eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { isAnchorData, type Refusal } from '@polygonlabs/primer-api-types';
import type { AppVariables, AppDeps, AuthUser } from '../app.ts';
import { logger } from '../logger.ts';
import type { CommentDTO, CreateThreadRequest, ThreadDTO, ThreadsListResponse } from '@polygonlabs/primer-api-types';
import { threads, threadPlacements, versions, comments, users } from '../db/schema.ts';
import { db } from '../db/client.ts';
import { actorName, authorColumns } from '../lib/actors.ts';
import { transactionWithEvents } from '../lib/events.ts';
import { validateAndCleanMentions } from '../notifications/mentions.ts';
import type { Visibility } from '../lib/permissions.ts';
import { loadEffectiveRole, canRead, canComment, ownerPersonOf } from '../lib/permissions.ts';

async function loadDocContextForVersion(
  versionId: string,
): Promise<
  | { ok: false }
  | { ok: true; docId: string; uploaderId: string; visibility: Visibility }
> {
  const [r] = (await db.execute(sql`
    SELECT d.id AS "docId",
           d.uploader_id AS "uploaderId",
           d.visibility   AS "visibility",
           d.deleted_at   AS "deletedAt"
    FROM versions v
    INNER JOIN documents d ON d.id = v.document_id
    WHERE v.id = ${versionId}
    LIMIT 1
  `)) as unknown as {
    docId: string;
    uploaderId: string;
    visibility: Visibility;
    deletedAt: Date | null;
  }[];
  if (!r) return { ok: false };
  if (r.deletedAt !== null) return { ok: false };
  return { ok: true, docId: r.docId, uploaderId: r.uploaderId, visibility: r.visibility };
}

async function loadDocContextForThread(
  threadId: string,
): Promise<
  | { ok: false }
  | { ok: true; docId: string; uploaderId: string; visibility: Visibility }
> {
  const [r] = (await db.execute(sql`
    SELECT d.id AS "docId",
           d.uploader_id AS "uploaderId",
           d.visibility   AS "visibility",
           d.deleted_at   AS "deletedAt"
    FROM threads t
    INNER JOIN versions v ON v.id = t.version_id
    INNER JOIN documents d ON d.id = v.document_id
    WHERE t.id = ${threadId}
    LIMIT 1
  `)) as unknown as {
    docId: string;
    uploaderId: string;
    visibility: Visibility;
    deletedAt: Date | null;
  }[];
  if (!r) return { ok: false };
  if (r.deletedAt !== null) return { ok: false };
  return { ok: true, docId: r.docId, uploaderId: r.uploaderId, visibility: r.visibility };
}

interface ThreadRow {
  id: string;
  versionId: string;
  versionNumber: number;
  anchor: unknown;
  /** Present when listing a version: the anchor there (null = context changed). */
  placementAnchor?: unknown;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolvedByDisplayName: string | null;
  createdAt: Date;
}

interface CommentRow {
  id: string;
  threadId: string;
  authorId: string;
  authorDisplayName: string;
  authorKind: 'person' | 'agent';
  authorVia: string | null;
  body: string;
  mentions: string[];
  createdAt: Date;
  updatedAt: Date | null;
  deletedAt: Date | null;
}

function commentToDTO(row: CommentRow): CommentDTO {
  const isTombstoned = row.deletedAt !== null;
  return {
    id: row.id,
    threadId: row.threadId,
    authorId: row.authorId,
    authorDisplayName: row.authorDisplayName,
    authorKind: row.authorKind,
    authorVia: row.authorVia,
    body: isTombstoned ? '' : row.body,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    mentions: row.mentions,
  };
}

function threadToDTO(row: ThreadRow, threadComments: CommentRow[]): ThreadDTO {
  const placed = row.placementAnchor === undefined ? row.anchor : row.placementAnchor;
  return {
    id: row.id,
    versionId: row.versionId,
    versionNumber: row.versionNumber,
    anchor: (placed ?? row.anchor) as ThreadDTO['anchor'],
    contextChanged: placed === null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
    resolvedByDisplayName: row.resolvedByDisplayName,
    createdAt: row.createdAt.toISOString(),
    comments: threadComments.map(commentToDTO),
  };
}

async function computeVersionEtag(versionId: string): Promise<string> {
  const result = await db.execute(sql`
    SELECT
      COALESCE(GREATEST(
        MAX(t.created_at), MAX(t.resolved_at),
        MAX(c.created_at), MAX(c.updated_at), MAX(c.deleted_at)
      ), 'epoch'::timestamptz) AS max_ts,
      COUNT(DISTINCT t.id)::int AS thread_count,
      COUNT(DISTINCT t.id) FILTER (WHERE t.resolved_at IS NOT NULL)::int AS resolved_count,
      COUNT(c.id)::int AS comment_count
    FROM thread_placements p
    INNER JOIN threads t ON t.id = p.thread_id
    LEFT JOIN comments c ON c.thread_id = t.id
    WHERE p.version_id = ${versionId}
  `);
  const row = (result as unknown as {
    max_ts: string | Date;
    thread_count: number;
    resolved_count: number;
    comment_count: number;
  }[])[0];
  const maxTsIso = row.max_ts instanceof Date ? row.max_ts.toISOString() : new Date(row.max_ts).toISOString();
  const hash = createHash('sha256')
    .update(`${maxTsIso}|${row.thread_count}|${row.resolved_count}|${row.comment_count}`)
    .digest('hex')
    .slice(0, 16);
  return `W/"${hash}"`;
}

const MAX_BODY = 5000;

function validateBody(raw: unknown): { ok: true; body: string } | { ok: false } {
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BODY) return { ok: false };
  return { ok: true, body: trimmed };
}

async function loadThreadDTO(threadId: string): Promise<ThreadDTO | null> {
  const [row] = (await db
    .select({
      id: threads.id,
      versionId: threads.versionId,
      versionNumber: versions.versionNumber,
      anchor: threads.anchor,
      resolvedAt: threads.resolvedAt,
      resolvedBy: threads.resolvedBy,
      resolvedByDisplayName: actorName,
      createdAt: threads.createdAt,
    })
    .from(threads)
    .innerJoin(versions, eq(versions.id, threads.versionId))
    .leftJoin(users, eq(users.id, threads.resolvedBy))
    .where(eq(threads.id, threadId))) as ThreadRow[];
  if (!row) return null;

  const commentRows = (await db
    .select({
      id: comments.id,
      threadId: comments.threadId,
      authorId: comments.authorId,
      ...authorColumns,
      body: comments.body,
      mentions: comments.mentions,
      createdAt: comments.createdAt,
      updatedAt: comments.updatedAt,
      deletedAt: comments.deletedAt,
    })
    .from(comments)
    .innerJoin(users, eq(users.id, comments.authorId))
    .where(eq(comments.threadId, threadId))
    .orderBy(comments.createdAt)) as CommentRow[];

  return threadToDTO(row, commentRows);
}

export type ResolveResult =
  | { ok: true; thread: ThreadDTO }
  | { ok: false; status: 403 | 404; error: 'forbidden' | 'not_found'; refusal: Refusal };

/** Resolves a thread as `user`. Shared by the REST route and the MCP
 *  resolve tool; see authorizeThreadMutation for who may. */
export async function resolveThread(user: AuthUser, threadId: string): Promise<ResolveResult> {
  const authz = await authorizeThreadMutation(threadId, user);
  if (!authz.ok) return authz;
  const { ctx } = authz;

  const refused = await transactionWithEvents(async (tx, emit) => {
    if (!(await lockThreadForMutation(tx, threadId, ctx.docId, user))) return true;
    await tx
      .update(threads)
      .set({ resolvedAt: new Date(), resolvedBy: user.id })
      .where(eq(threads.id, threadId));
    emit({
      documentId: ctx.docId,
      actorId: user.id,
      type: 'thread.resolved',
      payload: { document_id: ctx.docId, thread_id: threadId, by: user.id },
    });
    return false;
  });
  if (refused) return { ok: false, status: 403, error: 'forbidden', refusal: AGENT_BLOCKED };
  const dto = await loadThreadDTO(threadId);
  if (!dto) return { ok: false, status: 404, error: 'not_found', refusal: THREAD_NOT_FOUND };
  return { ok: true, thread: dto };
}

export function registerThreadRoutes(
  app: Hono<{ Variables: AppVariables }>,
  deps: AppDeps
): void {
  app.get('/api/versions/:versionId/threads', async (c) => {
    const versionId = c.req.param('versionId');

    const ctx = await loadDocContextForVersion(versionId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const eff = await loadEffectiveRole({ id: ctx.docId, uploaderId: ctx.uploaderId, visibility: ctx.visibility as Visibility }, user);
    if (!canRead(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    const currentEtag = await computeVersionEtag(versionId);
    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch && ifNoneMatch === currentEtag) {
      return new Response(null, {
        status: 304,
        headers: { etag: currentEtag },
      });
    }

    const threadRows = (await db
      .select({
        id: threads.id,
        versionId: threads.versionId,
        versionNumber: versions.versionNumber,
        anchor: threads.anchor,
        resolvedAt: threads.resolvedAt,
        resolvedBy: threads.resolvedBy,
        resolvedByDisplayName: actorName,
        createdAt: threads.createdAt,
        placementAnchor: threadPlacements.anchor,
      })
      .from(threadPlacements)
      .innerJoin(threads, eq(threads.id, threadPlacements.threadId))
      .innerJoin(versions, eq(versions.id, threads.versionId))
      .leftJoin(users, eq(users.id, threads.resolvedBy))
      .where(eq(threadPlacements.versionId, versionId))
      .orderBy(threads.createdAt)) as ThreadRow[];

    const commentRows =
      threadRows.length === 0
        ? []
        : ((await db
            .select({
              id: comments.id,
              threadId: comments.threadId,
              authorId: comments.authorId,
              ...authorColumns,
              body: comments.body,
              mentions: comments.mentions,
              createdAt: comments.createdAt,
              updatedAt: comments.updatedAt,
              deletedAt: comments.deletedAt,
            })
            .from(comments)
            .innerJoin(users, eq(users.id, comments.authorId))
            .where(
              sql`${comments.threadId} IN (${sql.join(
                threadRows.map((t) => sql`${t.id}`),
                sql`, `
              )})`
            )
            .orderBy(comments.createdAt)) as CommentRow[]);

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

    const ctx = await loadDocContextForVersion(versionId);
    if (!ctx.ok) return c.json({ error: 'not_found' }, 404);
    const user = c.get('user');
    const eff = await loadEffectiveRole({ id: ctx.docId, uploaderId: ctx.uploaderId, visibility: ctx.visibility as Visibility }, user);
    if (!canComment(ctx.visibility, eff)) return c.json({ error: 'not_found' }, 404);

    let payload: Partial<CreateThreadRequest>;
    try {
      payload = (await c.req.json()) as Partial<CreateThreadRequest>;
    } catch {
      return c.json({ error: 'invalid_body', message: 'JSON parse failed' }, 400);
    }

    if (!isAnchorData(payload.anchor)) {
      return c.json(
        { error: 'invalid_anchor', message: 'Anchor must be a TextRangeAnchor, ElementPathAnchor, LiveRangeAnchor or PageTextAnchor.' },
        400
      );
    }

    const bodyValidation = validateBody(payload.body);
    if (!bodyValidation.ok) {
      return c.json(
        { error: 'invalid_body', message: `Body must be 1–${MAX_BODY} chars after trim.` },
        400
      );
    }

    // Reject posting to a non-latest version, and fetch doc/version context for notifier.
    const [latestRow] = (await db.execute(sql`
      SELECT MAX(v2.version_number)::int AS max_n,
             v.version_number::int AS this_n,
             v.id AS version_id,
             d.id AS doc_id,
             d.title AS doc_title,
             d.mode AS mode,
             d.format AS format,
             ${ownerPersonOf(sql`d.uploader_id`)} AS uploader_id
      FROM versions v
      INNER JOIN documents d ON d.id = v.document_id
      INNER JOIN versions v2 ON v2.document_id = d.id
      WHERE v.id = ${versionId}
      GROUP BY v.version_number, v.id, d.id, d.title, d.mode, d.format, d.uploader_id
    `)) as unknown as {
      mode: string;
      format: string | null;
      max_n: number | null;
      this_n: number | null;
      version_id: string;
      doc_id: string;
      doc_title: string;
      uploader_id: string;
    }[];

    if (!latestRow || latestRow.this_n === null) {
      return c.json({ error: 'not_found' }, 404);
    }
    // A live document's threads hang on version 1 (the live text); its later
    // versions are frozen exports.
    const live = latestRow.mode === 'live';
    if (live ? latestRow.this_n !== 1 : latestRow.this_n !== latestRow.max_n) {
      return c.json({ error: 'not_latest_version', message: 'Cannot post to a non-latest version.' }, 409);
    }

    // A live document anchors by Yjs relative positions (in its blocks, or in
    // a live HTML page's text), an immutable one by text or element: the other
    // kinds can never be placed (or carried).
    const liveKind = !live ? null : latestRow.format === 'html' ? 'page-text' : 'live-range';
    const anchorKind = payload.anchor.type === 'live-range' || payload.anchor.type === 'page-text' ? payload.anchor.type : null;
    if (liveKind !== anchorKind) {
      return c.json(
        {
          error: 'invalid_anchor',
          message: liveKind ? `This live document takes ${liveKind} anchors only.` : `${anchorKind} anchors belong to live documents.`,
        },
        400
      );
    }

    // Validate mentions before touching the DB.
    const rawMentions = (payload as { mentions?: unknown }).mentions;
    let validated;
    if (rawMentions === undefined || (Array.isArray(rawMentions) && rawMentions.length === 0)) {
      validated = { ok: true as const, mentions: [] };
    } else {
      const userRows = await db.select({ id: users.id }).from(users);
      const knownUserIds = new Set(userRows.map((r) => r.id));
      validated = validateAndCleanMentions(rawMentions as string[], user.id, knownUserIds);
    }
    if (!validated.ok) {
      return c.json({ error: validated.error, message: validated.message }, 400);
    }
    const cleanedMentions = validated.mentions;

    const threadId = uuidv7();
    const commentId = uuidv7();
    const insertedAt = new Date();

    // Lock the document row (a publish holds it exclusively) and recheck: a publish that
    // committed since the check above would leave this thread placed only on the old version.
    const stale = await transactionWithEvents(async (tx, emit) => {
      await lockDocumentForThreads(tx, latestRow.doc_id);
      const [now] = (await tx.execute(sql`
        SELECT MAX(version_number)::int AS max_n FROM versions WHERE document_id = ${latestRow.doc_id}
      `)) as unknown as { max_n: number }[];
      if (!live && now?.max_n !== latestRow.this_n) return true;
      await tx.insert(threads).values({
        id: threadId,
        documentId: latestRow.doc_id,
        versionId,
        anchor: payload.anchor!,
      });
      await tx.insert(threadPlacements).values({ threadId, versionId, anchor: payload.anchor! });
      await tx.insert(comments).values({
        id: commentId,
        threadId,
        authorId: user.id,
        body: bodyValidation.body,
        mentions: cleanedMentions,
      });
      emit({
        documentId: latestRow.doc_id,
        versionId,
        actorId: user.id,
        type: 'comment.created',
        payload: {
          document_id: latestRow.doc_id,
          version_id: versionId,
          thread_id: threadId,
          comment_id: commentId,
          author_id: user.id,
        },
      });
      return false;
    });
    if (stale) {
      return c.json({ error: 'not_latest_version', message: 'Cannot post to a non-latest version.' }, 409);
    }

    void deps.notifier
      .notifyComment({
        doc: { id: latestRow.doc_id, title: latestRow.doc_title },
        version: { id: latestRow.version_id, versionNumber: latestRow.this_n },
        thread: { id: threadId },
        comment: { id: commentId, body: bodyValidation.body, createdAt: insertedAt },
        mentionedUserIds: cleanedMentions,
        participantUserIds: [],
        uploaderUserId: latestRow.uploader_id,
        actorUserId: user.id,
      })
      .catch((err) => logger.error({ err, commentId }, 'notifier failed'));

    const dto = await loadThreadDTO(threadId);
    if (!dto) return c.json({ error: 'internal' }, 500);
    return c.json({ ...dto, commentId }, 201);
  });

  app.post('/api/threads/:threadId/resolve', async (c) => {
    const out = await resolveThread(c.get('user'), c.req.param('threadId'));
    if (!out.ok) return c.json({ error: out.error, refusal: out.refusal }, out.status);
    return c.json(out.thread, 200);
  });

  app.post('/api/threads/:threadId/reopen', async (c) => {
    const threadId = c.req.param('threadId');
    const user = c.get('user');
    const authz = await authorizeThreadMutation(threadId, user);
    if (!authz.ok) return c.json({ error: authz.error, refusal: authz.refusal }, authz.status);
    const { ctx } = authz;

    const refused = await transactionWithEvents(async (tx, emit) => {
      if (!(await lockThreadForMutation(tx, threadId, ctx.docId, user))) return true;
      await tx
        .update(threads)
        .set({ resolvedAt: null, resolvedBy: null })
        .where(eq(threads.id, threadId));
      await placeReopened(tx, threadId);
      emit({
        documentId: ctx.docId,
        actorId: user.id,
        type: 'thread.updated',
        payload: { document_id: ctx.docId, thread_id: threadId, by: user.id },
      });
      return false;
    });
    if (refused) return c.json({ error: 'forbidden', refusal: AGENT_BLOCKED }, 403);
    const dto = await loadThreadDTO(threadId);
    if (!dto) return c.json({ error: 'not_found' }, 404);
    return c.json(dto, 200);
  });
}

const AGENT_BLOCKED: Refusal = {
  code: 'forbidden',
  message: 'A person wrote in this thread, so an agent cannot resolve or reopen it.',
  fix: 'Reply in the thread and ask a person to resolve it.',
};

/** Locks what a resolve or reopen changes, then decides whether this caller may.
 *  The document lock orders it against a publish; the thread lock conflicts with
 *  the key-share a new comment's insert takes, so "a person wrote here" is judged
 *  on the thread as it is when the change is made. False when an agent is barred. */
async function lockThreadForMutation(tx: Tx, threadId: string, docId: string, user: AuthUser): Promise<boolean> {
  await lockDocumentForThreads(tx, docId);
  await tx.execute(sql`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`);
  if (user.kind !== 'agent') return true;
  const [row] = (await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM comments c INNER JOIN users u ON u.id = c.author_id
                    WHERE c.thread_id = ${threadId} AND u.kind = 'person') AS "personWrote"
  `)) as unknown as { personWrote: boolean }[];
  return !row.personWrote;
}

const THREAD_NOT_FOUND: Refusal = {
  code: 'not_found',
  message: 'Thread not found.',
  fix: 'Check the thread id; list threads with primer_get_comments.',
};

/**
 * Who may resolve or reopen a thread: the document owner or the thread's
 * starter (its first comment's author). An agent additionally may only when
 * no person has written in the thread (deleted comments included): a
 * person's feedback is closed by a person.
 */
async function authorizeThreadMutation(
  threadId: string,
  user: AuthUser,
): Promise<
  | { ok: true; ctx: { docId: string } }
  | { ok: false; status: 403 | 404; error: 'forbidden' | 'not_found'; refusal: Refusal }
> {
  const ctx = await loadDocContextForThread(threadId);
  const notFound = { ok: false, status: 404, error: 'not_found', refusal: THREAD_NOT_FOUND } as const;
  if (!ctx.ok) return notFound;
  const eff = await loadEffectiveRole({ id: ctx.docId, uploaderId: ctx.uploaderId, visibility: ctx.visibility }, user);
  if (!canRead(ctx.visibility, eff)) return notFound;

  const [row] = (await db.execute(sql`
    SELECT
      (SELECT c.author_id FROM comments c
        WHERE c.thread_id = ${threadId}
        ORDER BY c.created_at ASC
        LIMIT 1) AS "firstAuthorId",
      EXISTS (SELECT 1 FROM comments c
                INNER JOIN users u ON u.id = c.author_id
               WHERE c.thread_id = ${threadId} AND u.kind = 'person') AS "personWrote"
  `)) as unknown as { firstAuthorId: string | null; personWrote: boolean }[];

  if (user.kind === 'agent' && row.personWrote) {
    return {
      ok: false,
      status: 403,
      error: 'forbidden',
      refusal: AGENT_BLOCKED,
    };
  }
  if (eff === 'owner' || row.firstAuthorId === user.id) return { ok: true, ctx };
  return {
    ok: false,
    status: 403,
    error: 'forbidden',
    refusal: {
      code: 'forbidden',
      message: 'Only the document owner or the person who started the thread can resolve or reopen it.',
      fix: 'Reply in the thread instead.',
    },
  };
}
