import * as Y from '@y/y';
import { resolvedPositionsToRelativePositions } from '@y/prosemirror';
import type { BlockNoteEditor } from '@blocknote/core';
import { MAIN_TAB } from '@primer/blocks';
import { ThreadStore, ThreadStoreAuth, type CommentData, type ThreadData } from '@blocknote/core/comments';
import type {
  CommentDTO,
  LiveRangeAnchor,
  ThreadDTO,
  ThreadsListResponse,
} from '@polygonlabs/primer-api-types';
import { api } from '../lib/fetch.ts';

/** The viewer as the store needs it: who they are and what they may do. */
export type StoreViewer = { id: string; isOwner: boolean; canComment: boolean };

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * BlockNote's comments UI over Primer's threads. Threads live in Postgres, on
 * the live document's version row. Nothing is written into the Y document: a
 * commenter's socket is read-only, so a thread's place is its anchor, the
 * quote plus start and end as Yjs relative positions. Highlights are drawn
 * from those positions (commentHighlights.ts), and a thread whose range has
 * gone empty stays in the list, orphaned, until it is resolved.
 */
export class PrimerThreadStore extends ThreadStore {
  private threads = new Map<string, ThreadData>();
  private anchors = new Map<string, LiveRangeAnchor>();
  /** Display names of the people seen in threads. */
  readonly names = new Map<string, string>();
  private subscribers = new Set<(threads: Map<string, ThreadData>) => void>();
  /** Set once the editor exists: thread creation reads its selection. */
  editor: BlockNoteEditor<any, any, any> | null = null;
  /**
   * The document itself, set while the editor shows the suggestion branch:
   * a thread always anchors to the document's own text, never to text that
   * is only suggested.
   */
  main: Y.Doc | null = null;

  /** `tab`: the document tab the editor shows; the store lists and creates that tab's threads only. */
  constructor(
    private readonly versionId: string,
    viewer: StoreViewer,
    private readonly tab: string = MAIN_TAB,
    private readonly fetcher: Fetch = api,
  ) {
    super(new PrimerThreadStoreAuth(viewer));
  }

  /**
   * Display names for user ids (people and agents, as Primer names them),
   * for comment authors and suggestion authors alike. Never a raw id: an id
   * Primer doesn't know reads "Someone".
   */
  async resolveNames(ids: string[]): Promise<Map<string, string>> {
    const missing = [...new Set(ids)].filter((id) => !this.names.has(id));
    if (missing.length > 0) {
      const res = await this.fetcher(`/api/users/names?ids=${missing.map(encodeURIComponent).join(',')}`).catch(() => null);
      if (res?.ok) {
        const body = (await res.json()) as { names: Record<string, string> };
        for (const [id, name] of Object.entries(body.names)) this.names.set(id, name);
      }
    }
    return new Map(ids.map((id) => [id, this.names.get(id) ?? 'Someone']));
  }

  /** Re-reads the document's threads (on load, after every change here, and on a timer). */
  async refresh(): Promise<void> {
    const res = await this.fetcher(`/api/versions/${this.versionId}/threads`).catch(() => null);
    if (!res?.ok) return;
    const body = (await res.json()) as ThreadsListResponse;
    const threads = new Map<string, ThreadData>();
    const anchors = new Map<string, LiveRangeAnchor>();
    for (const dto of body.threads) {
      if (dto.anchor.type !== 'live-range' || (dto.anchor.tab ?? MAIN_TAB) !== this.tab) continue;
      for (const c of dto.comments) this.names.set(c.authorId, c.authorDisplayName);
      threads.set(dto.id, this.toThreadData(dto, dto.anchor));
      anchors.set(dto.id, dto.anchor);
    }
    this.threads = threads;
    this.anchors = anchors;
    this.notify();
  }

  /** A thread's anchor, for drawing its highlight. */
  anchorOf(threadId: string): LiveRangeAnchor | undefined {
    return this.anchors.get(threadId);
  }

  private notify(): void {
    for (const cb of this.subscribers) cb(this.threads);
  }

  private toThreadData(dto: ThreadDTO, anchor: LiveRangeAnchor): ThreadData {
    const comments = dto.comments.map((c) => toCommentData(c));
    const last = comments.reduce((at, c) => (c.updatedAt > at ? c.updatedAt : at), new Date(dto.createdAt));
    return {
      type: 'thread',
      id: dto.id,
      createdAt: new Date(dto.createdAt),
      updatedAt: last,
      comments,
      resolved: dto.resolvedAt !== null,
      resolvedUpdatedAt: dto.resolvedAt ? new Date(dto.resolvedAt) : undefined,
      resolvedBy: dto.resolvedBy ?? undefined,
      metadata: { quote: anchor.quote, starterId: dto.comments[0]?.authorId ?? null },
    };
  }

  /** The thread's place is its anchor: nothing to write into the document. */
  addThreadToDocument = async (): Promise<void> => undefined;

  createThread = async (options: { initialComment: { body: unknown } }): Promise<ThreadData> => {
    const editor = this.editor;
    if (!editor) throw new Error('The editor is not ready.');
    const view = editor.prosemirrorView;
    const { $from, $to, from, to } = view.state.selection;
    const [start, end] = resolvedPositionsToRelativePositions(view, [$from, $to]);
    if (!start || !end || from === to) throw new Error('Select some text to comment on.');
    // The suggestion branch shares the document's Yjs ids, so a range of the
    // document's own text is the same range in both.
    if (this.main && [start, end].some((p) => Y.createAbsolutePositionFromRelativePosition(p, this.main!) === null)) {
      throw new Error('Comment on the document’s own text: suggested text is not part of it yet.');
    }
    const anchor: LiveRangeAnchor = {
      type: 'live-range',
      ...(this.tab === MAIN_TAB ? {} : { tab: this.tab }),
      quote: view.state.doc.textBetween(from, to, '\n') || ' ',
      anchor: Y.relativePositionToJSON(start),
      head: Y.relativePositionToJSON(end),
    };
    const res = await this.fetcher(
      `/api/versions/${this.versionId}/threads`,
      json('POST', { anchor, body: bodyToText(options.initialComment.body) }),
    );
    if (!res.ok) throw new Error(await refusalOf(res));
    const dto = (await res.json()) as ThreadDTO;
    const thread = this.toThreadData(dto, anchor);
    this.threads = new Map(this.threads).set(thread.id, thread);
    this.anchors.set(thread.id, anchor);
    this.notify();
    return thread;
  };

  addComment = async (options: { comment: { body: unknown }; threadId: string }): Promise<CommentData> => {
    const res = await this.mutate(`/api/threads/${options.threadId}/comments`, json('POST', { body: bodyToText(options.comment.body) }));
    const out = (await res.json()) as { comment: CommentDTO };
    return toCommentData(out.comment);
  };

  updateComment = async (options: { comment: { body: unknown }; commentId: string }): Promise<void> => {
    await this.mutate(`/api/comments/${options.commentId}`, json('PATCH', { body: bodyToText(options.comment.body) }));
  };

  deleteComment = async (options: { commentId: string }): Promise<void> => {
    await this.mutate(`/api/comments/${options.commentId}`, { method: 'DELETE' });
  };

  deleteThread = async (): Promise<void> => {
    throw new Error('Threads are resolved, not deleted.');
  };

  resolveThread = async (options: { threadId: string }): Promise<void> => {
    await this.mutate(`/api/threads/${options.threadId}/resolve`, { method: 'POST' });
  };

  unresolveThread = async (options: { threadId: string }): Promise<void> => {
    await this.mutate(`/api/threads/${options.threadId}/reopen`, { method: 'POST' });
  };

  addReaction = async (): Promise<void> => {
    throw new Error('Reactions are not supported.');
  };

  deleteReaction = async (): Promise<void> => {
    throw new Error('Reactions are not supported.');
  };

  getThread = (threadId: string): ThreadData => {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`thread ${threadId} not found`);
    return thread;
  };

  getThreads = (): Map<string, ThreadData> => this.threads;

  subscribe = (cb: (threads: Map<string, ThreadData>) => void): (() => void) => {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  };

  private async mutate(path: string, init: RequestInit): Promise<Response> {
    const res = await this.fetcher(path, init);
    if (!res.ok) throw new Error(await refusalOf(res));
    void this.refresh();
    return res;
  }
}

/**
 * Mirrors the server's rules so the UI only offers what will succeed:
 * commenting needs comment access; people edit and delete their own comments;
 * the owner or the thread's starter resolves; threads are never deleted.
 */
export class PrimerThreadStoreAuth extends ThreadStoreAuth {
  constructor(private readonly viewer: StoreViewer) {
    super();
  }
  canCreateThread = () => this.viewer.canComment;
  canAddComment = () => this.viewer.canComment;
  canUpdateComment = (comment: CommentData) => comment.userId === this.viewer.id;
  canDeleteComment = (comment: CommentData) => comment.userId === this.viewer.id;
  canDeleteThread = () => false;
  canResolveThread = (thread: ThreadData) => this.mayResolve(thread);
  canUnresolveThread = (thread: ThreadData) => this.mayResolve(thread);
  canAddReaction = () => false;
  canDeleteReaction = () => false;
  private mayResolve(thread: ThreadData): boolean {
    return this.viewer.isOwner || (thread.metadata as { starterId?: string }).starterId === this.viewer.id;
  }
}

function toCommentData(c: CommentDTO): CommentData {
  const base = {
    type: 'comment' as const,
    id: c.id,
    userId: c.authorId,
    createdAt: new Date(c.createdAt),
    updatedAt: new Date(c.updatedAt ?? c.createdAt),
    reactions: [],
    metadata: { authorName: c.authorDisplayName },
  };
  return c.deletedAt
    ? { ...base, deletedAt: new Date(c.deletedAt), body: undefined }
    : { ...base, body: textToBody(c.body) };
}

/** Primer stores comment text; BlockNote's comment editor holds blocks. */
export function bodyToText(body: unknown): string {
  const blocks = Array.isArray(body) ? (body as { content?: unknown }[]) : [];
  return blocks
    .map((block) =>
      typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? (block.content as { type?: string; text?: string }[]).map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('')
          : '',
    )
    .join('\n')
    .trim();
}

export function textToBody(text: string): { type: 'paragraph'; content: string }[] {
  return text.split('\n').map((line) => ({ type: 'paragraph', content: line }));
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

async function refusalOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
  return body?.message ?? body?.error ?? `The request failed (${res.status}).`;
}
