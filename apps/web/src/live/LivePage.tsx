import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Y from '@y/y';
import type { LivePageInfo, PageTextAnchor, ThreadDTO, ThreadsListResponse } from '@polygonlabs/primer-api-types';
import type { BridgeFeature, InboundProtocolMessage, OutboundProtocolMessage, SerializableRect } from '../companion/protocol.ts';
import { handleOpenExternal } from '../companion/client.ts';
import { ArtifactIframe } from '../components/ArtifactIframe.tsx';
import { CommentRow, DeletedCommentRow } from '../components/ThreadCard.tsx';
import { commentRowModels } from '../lib/commentRows.ts';
import { api } from '../lib/fetch.ts';
import { useArtifactEvents } from '../lib/useArtifactEvents.tsx';
import { useMediaQuery } from '../lib/useMediaQuery.ts';
import { htmlFilename } from '../lib/exportComments.ts';
import { ConnectionStatus } from './ConnectionStatus.tsx';
import { createLiveConnection, fetchLiveInfo, type LiveConnection } from './liveConnection.ts';
import { editablePids, MAX_PID_TEXT, PAGE_TEXT, readText, textNode, writeText } from './pageText.ts';
import type { StoreViewer } from './PrimerThreadStore.ts';

export type LivePageProps = {
  documentId: string;
  documentTitle: string;
  /** Owners and editors type; everyone else's socket is read-only. */
  canWrite: boolean;
  /** May the page submit document events as this viewer (owner, editor, responder)? */
  canRespond: boolean;
  viewer: StoreViewer & { name: string };
  theme: 'light' | 'dark';
  /** Told the page's connection as it opens and closes (the header's presence row reads its awareness). */
  onProvider?: (provider: LiveConnection['provider'] | null) => void;
};

/** Threads change on the server without a socket event; the list is re-read this often. */
const THREAD_POLL_MS = 15_000;
const FEATURES: BridgeFeature[] = ['page-text'];

/**
 * A live HTML page: the page itself in its sandboxed frame (its scripts,
 * buttons and links work as authored), showing people's current text, and an
 * editor Primer draws over a text element when someone clicks it. Typing
 * happens in Primer's window, never inside the page.
 */
export default function LivePage(props: LivePageProps) {
  const [live, setLive] = useState<LiveConnection | null>(null);
  const [info, setInfo] = useState<LivePageInfo | null>(null);
  const [synced, setSynced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { onProvider } = props;

  useEffect(() => {
    let cancelled = false;
    let created: LiveConnection | null = null;
    setError(null);
    Promise.all([fetchLiveInfo(props.documentId), fetchPageInfo(props.documentId)])
      .then(([liveInfo, pageInfo]) => {
        if (cancelled) return;
        created = createLiveConnection(liveInfo);
        created.provider.on('sync', (state: boolean) => state && setSynced(true));
        if (created.provider.synced) setSynced(true);
        setInfo(pageInfo);
        setLive(created);
        onProvider?.(created.provider);
      })
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
      setSynced(false);
      setLive(null);
      onProvider?.(null);
      created?.destroy();
    };
  }, [props.documentId, attempt, onProvider]);

  if (error) {
    return (
      <div className="flex flex-1 flex-col items-start gap-2 p-6" role="alert">
        <p className="text-sm text-red-700 dark:text-red-400">Could not open this page. {error}</p>
        <button type="button" onClick={() => setAttempt((n) => n + 1)} className="rounded border border-neutral-400 px-3 py-1 text-sm dark:border-neutral-600">
          Try again
        </button>
      </div>
    );
  }
  if (!live || !info || !synced) {
    return (
      <div className="p-6 text-sm text-neutral-600 dark:text-neutral-400" role="status">
        Connecting…
      </div>
    );
  }
  // A new HTML version is a new base: the frame, its elements and their
  // editors start over on it (the text people wrote stays in the live doc).
  const reloadBase = () =>
    void fetchPageInfo(props.documentId)
      // A later base has a higher version number: a slow read never puts back an older one.
      .then((next) => setInfo((cur) => (cur && cur.versionNumber >= next.versionNumber ? cur : next)))
      .catch(() => undefined);
  return <LivePageView key={info.versionId} live={live} info={info} onNewBase={reloadBase} {...props} />;
}

async function fetchPageInfo(documentId: string): Promise<LivePageInfo> {
  const res = await api(`/api/documents/${encodeURIComponent(documentId)}/page`);
  if (!res.ok) throw new Error(`page refused: ${res.status}`);
  return (await res.json()) as LivePageInfo;
}

type Open = { pid: string; select?: [number, number] };

function LivePageView({
  live,
  info,
  onNewBase,
  documentId,
  documentTitle,
  canWrite,
  canRespond,
  viewer,
  theme,
}: LivePageProps & { live: LiveConnection; info: LivePageInfo; onNewBase: () => void }) {
  const { doc } = live;
  const [reported, setReported] = useState<{ pid: string; text: string }[] | null>(null);
  const [rects, setRects] = useState<Record<string, SerializableRect>>({});
  const [open, setOpen] = useState<Open | null>(null);
  const [showComments, setShowComments] = useState(false);
  const post = useRef<((msg: OutboundProtocolMessage) => void) | null>(null);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const threads = useThreads(info.threadVersionId);
  // A comment link (#thread-<id>, as notifications send) opens the panel on that thread once it loads.
  const [linked, setLinked] = useState(() => /^#thread-(.+)$/.exec(window.location.hash)?.[1] ?? null);
  useEffect(() => {
    if (linked && threads.all.some((t) => t.id === linked)) setShowComments(true);
  }, [linked, threads.all]);
  const [scale, setScale] = useState(1);
  const wrapper = useRef<HTMLDivElement | null>(null);
  // Fit to width on phones, as the immutable view does.
  const isMobile = useMediaQuery('(max-width: 767px)');

  // Document events, relayed and submitted exactly as on an immutable page.
  const events = useArtifactEvents({
    docId: documentId,
    documentTitle,
    userId: viewer.id,
    mayWrite: canRespond,
    senderRef: post,
    onDocChange: (row) => {
      if (row.type === 'version.published') onNewBase();
      else if (row.type !== 'status') void threads.refresh();
    },
    onResync: () => {
      void threads.refresh();
      onNewBase();
    },
  });
  const { submit: submitEvents, replay: replayEvents, dropHeld } = events;

  /** The page as it reads now: its base with people's current text, as text, never markup. */
  const download = async () => {
    const res = await api(`/api/versions/${info.versionId}/content`);
    if (!res.ok) return;
    const page = new DOMParser().parseFromString(await res.text(), 'text/html');
    page.querySelectorAll('[data-pid]').forEach((el) => {
      const pid = el.getAttribute('data-pid')!;
      if (!editable.has(pid)) return;
      el.textContent = '';
      readText(doc, pid, info.texts[pid]!)
        .split('\n')
        .forEach((line, i) => {
          if (i > 0) el.appendChild(page.createElement('br'));
          if (line) el.appendChild(page.createTextNode(line));
        });
    });
    const url = URL.createObjectURL(new Blob(['<!doctype html>\n' + page.documentElement.outerHTML], { type: 'text/html' }));
    const a = window.document.createElement('a');
    a.href = url;
    a.download = htmlFilename({ title: documentTitle }, { versionNumber: 1 }).replace(/-v1\.html$/, '.html');
    a.click();
    URL.revokeObjectURL(url);
  };

  const editable = useMemo(() => (reported ? editablePids(info.texts, reported) : new Set<string>()), [info, reported]);

  // Once the page reported its elements, show people's current text, and
  // again whenever it changes. Only text that changed is sent, so what the
  // page's own scripts did to other elements is left alone.
  useEffect(() => {
    if (!reported) return;
    const shown = new Map(Object.entries(info.texts));
    const push = () => {
      const texts: Record<string, string> = {};
      for (const pid of editable) {
        const text = readText(doc, pid, info.texts[pid]!);
        if (shown.get(pid) !== text) texts[pid] = text;
        shown.set(pid, text);
      }
      if (Object.keys(texts).length > 0) post.current?.({ type: 'set_page_texts', texts });
    };
    push();
    const map = doc.get(PAGE_TEXT);
    map.observeDeep(push);
    return () => map.unobserveDeep(push);
  }, [doc, info, reported, editable]);

  const onMessage = useCallback(
    (msg: InboundProtocolMessage) => {
      switch (msg.type) {
        case 'page_elements':
          setReported(msg.elements.map(({ pid, text }) => ({ pid, text })));
          setRects(Object.fromEntries(msg.elements.map((e) => [e.pid, e.rect])));
          return;
        case 'page_rects':
          setRects(msg.rects);
          return;
        case 'pid_clicked':
          setOpen({ pid: msg.pid });
          return;
        case 'open_external':
          handleOpenExternal(msg);
          return;
        case 'submit_events':
          submitEvents(msg.events, info.versionId);
          return;
        default:
          // Selections inside the page are not comments here: page text is commented in the editor.
          return;
      }
    },
    [submitEvents, info.versionId],
  );

  const inner = open ? rects[open.pid] : undefined;
  const openable = open !== null && editable.has(open.pid) && inner !== undefined && frame !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-live-page={documentId}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-neutral-200 px-3 py-1.5 dark:border-neutral-800 sm:px-4">
        <div className="flex min-w-0 items-center gap-3">
          <ConnectionStatus provider={live.provider} />
          <span className="hidden text-xs text-neutral-600 dark:text-neutral-400 sm:inline">
            {canWrite ? 'Click text to edit it.' : 'Click text to comment on it.'}
          </span>
        </div>
        <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => void download()}
          className="rounded px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          Download
        </button>
        <button
          type="button"
          onClick={() => void wrapper.current?.requestFullscreen?.()}
          className="rounded px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          Full screen
        </button>
        <button
          type="button"
          aria-pressed={showComments}
          onClick={() => setShowComments((v) => !v)}
          className={`rounded px-2.5 py-1 text-xs font-medium ${
            showComments
              ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
              : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800'
          }`}
        >
          Comments{threads.open.length > 0 ? ` (${threads.open.length})` : ''}
        </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1">
        <div ref={wrapper} className="relative min-w-0 flex-1 bg-white dark:bg-neutral-950">
          <ArtifactIframe
            src={`/api/versions/${info.versionId}/content`}
            anchors={[]}
            theme={theme}
            features={FEATURES}
            fitToWidth={isMobile}
            onScale={setScale}
            onMessage={onMessage}
            registerSender={(send) => {
              post.current = send;
              if (send) replayEvents(send);
              else {
                setReported(null);
                dropHeld();
              }
            }}
            frameRef={setFrame}
          />
          {openable && (
            <PageTextEditor
              key={open.pid}
              doc={doc}
              pid={open.pid}
              base={info.texts[open.pid]!}
              rect={clampRect(inner, frame, scale)}
              readOnly={!canWrite}
              canComment={viewer.canComment}
              select={open.select}
              onComment={(anchor, body) => threads.create(anchor, body)}
              onClose={() => setOpen(null)}
            />
          )}
        </div>
        {events.prompt}
        {showComments && (
          <aside aria-label="Comments" className="w-full shrink-0 overflow-y-auto border-l sm:w-80 border-neutral-200 dark:border-neutral-800" data-comments-panel>
            <PageComments
              doc={doc}
              threads={threads}
              viewer={viewer}
              linked={linked}
              onLinkedShown={() => setLinked(null)}
              onShow={(pid, range) => {
                setOpen({ pid, select: range ?? undefined });
                // On a phone the panel covers the page: get out of the way of the text.
                if (window.matchMedia('(max-width: 639px)').matches) setShowComments(false);
              }}
            />
          </aside>
        )}
      </div>
    </div>
  );
}

/** The element's rect in the wrapper (the frame drawn at `scale`), kept inside the frame's box. */
function clampRect(raw: SerializableRect, frame: HTMLIFrameElement, scale: number): SerializableRect {
  const r = { x: raw.x * scale, y: raw.y * scale, width: raw.width * scale, height: raw.height * scale };
  const w = frame.clientWidth * scale;
  const h = frame.clientHeight * scale;
  const x = Math.min(Math.max(r.x, 0), Math.max(w - 40, 0));
  const y = Math.min(Math.max(r.y, 0), Math.max(h - 40, 0));
  return { x, y, width: Math.min(Math.max(r.width, 0), w - x), height: Math.max(r.height, 0) };
}

// ── The editor over a text element ────────────────────────────────

type EditorProps = {
  doc: Y.Doc;
  pid: string;
  base: string;
  rect: SerializableRect;
  readOnly: boolean;
  canComment: boolean;
  select?: [number, number];
  onComment: (anchor: PageTextAnchor, body: string) => Promise<void>;
  onClose: () => void;
};

/**
 * A plain text editor bound to one pid's text. Every keystroke writes the
 * changed middle into the shared text; others' typing lands here with the
 * caret kept in place (relative positions). Closes on Escape and on a click
 * outside it.
 */
function PageTextEditor({ doc, pid, base, rect, readOnly, canComment, select, onComment, onClose }: EditorProps) {
  const box = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(() => readText(doc, pid, base));
  const [selection, setSelection] = useState<[number, number]>([0, 0]);
  const [composing, setComposing] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // The caret as positions in the shared text, so remote edits don't move it.
  const caret = useRef<[Y.RelativePosition, Y.RelativePosition] | null>(null);

  const remember = () => {
    const el = area.current;
    const node = textNode(doc, pid);
    if (!el) return;
    setSelection([el.selectionStart, el.selectionEnd]);
    caret.current = node
      ? [Y.createRelativePositionFromTypeIndex(node, el.selectionStart), Y.createRelativePositionFromTypeIndex(node, el.selectionEnd)]
      : null;
  };

  useEffect(() => {
    const map = doc.get(PAGE_TEXT);
    const onChange = (_event: unknown, tr: Y.Transaction) => {
      const next = readText(doc, pid, base);
      const el = area.current;
      setValue(next);
      // This editor's own typing already put the caret where the person wants it.
      if (tr.local || !el || !caret.current || document.activeElement !== el) return;
      const [a, b] = caret.current.map((p) => Y.createAbsolutePositionFromRelativePosition(p, doc)?.index ?? 0);
      requestAnimationFrame(() => el.setSelectionRange(a!, b!));
    };
    map.observeDeep(onChange);
    return () => map.unobserveDeep(onChange);
  }, [doc, pid, base]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.focus();
    if (select) el.setSelectionRange(select[0], select[1]);
    else if (!readOnly) el.setSelectionRange(el.value.length, el.value.length);
    remember();
    // Opening only: later changes keep the caret where the person put it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown, true);
    };
  }, [onClose]);

  const startComment = () => {
    const [from, to] = selection;
    if (from === to) return;
    // A thread anchors in the shared text (every pid has it from creation).
    if (!textNode(doc, pid)) return setFailed('This text can’t take comments yet.');
    remember();
    setComposing('');
  };

  const submitComment = async () => {
    const node = textNode(doc, pid);
    const body = composing?.trim();
    if (!node || !body) return;
    const [from, to] = selection;
    const anchor: PageTextAnchor = {
      type: 'page-text',
      pid,
      quote: value.slice(from, to),
      anchor: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(node, from)) as Record<string, unknown>,
      head: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(node, to)) as Record<string, unknown>,
    };
    try {
      await onComment(anchor, body);
      setComposing(null);
      setFailed(null);
    } catch (e) {
      setFailed((e as Error).message);
    }
  };

  const rows = Math.max(1, value.split('\n').length);
  return (
    <div
      ref={box}
      role="dialog"
      aria-label={readOnly ? 'Page text' : 'Edit page text'}
      data-page-editor={pid}
      className="absolute z-20 rounded border border-sky-600 bg-white p-1 shadow-lg dark:border-sky-400 dark:bg-neutral-900"
      style={{ left: rect.x - 4, top: rect.y - 4, width: Math.max(rect.width, 260) + 8 }}
    >
      <textarea
        ref={area}
        value={value}
        readOnly={readOnly}
        maxLength={MAX_PID_TEXT}
        rows={rows}
        aria-label={readOnly ? 'Text (view only)' : 'Text'}
        className="block w-full resize-none bg-transparent px-1 text-base text-neutral-900 outline-none dark:text-neutral-100"
        onChange={(e) => {
          const next = e.target.value;
          setValue(next);
          writeText(doc, pid, next, base);
          remember();
        }}
        onSelect={remember}
        onKeyUp={remember}
        onMouseUp={remember}
      />
      {composing !== null ? (
        <div className="mt-1 flex items-center gap-1 border-t border-neutral-200 pt-1 dark:border-neutral-700">
          <input
            autoFocus
            value={composing}
            onChange={(e) => setComposing(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitComment();
            }}
            placeholder="Add a comment"
            aria-label="Comment"
            className="h-7 min-w-0 flex-1 rounded border border-neutral-400 bg-white px-2 text-sm text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
          />
          <button
            type="button"
            onClick={() => void submitComment()}
            className="rounded bg-neutral-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            Post
          </button>
        </div>
      ) : (
        canComment &&
        selection[0] !== selection[1] && (
          <div className="mt-1 flex justify-end border-t border-neutral-200 pt-1 dark:border-neutral-700">
            <button
              type="button"
              onClick={startComment}
              className="rounded px-2.5 py-1 text-xs font-medium text-neutral-800 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              Comment
            </button>
          </div>
        )
      )}
      {failed && (
        <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">
          {failed}
        </p>
      )}
    </div>
  );
}

// ── Comments on page text ─────────────────────────────────────────

type PageThread = ThreadDTO & { anchor: PageTextAnchor };

function useThreads(versionId: string) {
  const [all, setAll] = useState<PageThread[]>([]);
  const refresh = useCallback(async () => {
    const res = await api(`/api/versions/${versionId}/threads`).catch(() => null);
    if (!res?.ok) return;
    const body = (await res.json()) as ThreadsListResponse;
    setAll(body.threads.filter((t): t is PageThread => t.anchor.type === 'page-text'));
  }, [versionId]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), THREAD_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const mutate = async (path: string, body?: unknown) => {
    const res = await api(path, body === undefined ? { method: 'POST' } : jsonPost(body));
    if (!res.ok) throw new Error(await refusalOf(res));
    await refresh();
  };
  return {
    versionId,
    all,
    refresh,
    open: all.filter((t) => t.resolvedAt === null),
    create: (anchor: PageTextAnchor, body: string) => mutate(`/api/versions/${versionId}/threads`, { anchor, body }),
    reply: (threadId: string, body: string) => mutate(`/api/threads/${threadId}/comments`, { body }),
    resolve: (threadId: string, resolved: boolean) => mutate(`/api/threads/${threadId}/${resolved ? 'resolve' : 'reopen'}`),
  };
}

function jsonPost(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

async function refusalOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
  return body?.message ?? body?.error ?? `The request failed (${res.status}).`;
}

/** Where a thread's range is now, or null when its text is gone (orphaned). */
function rangeOf(doc: Y.Doc, anchor: PageTextAnchor): [number, number] | null {
  try {
    const a = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(anchor.anchor), doc);
    const b = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(anchor.head), doc);
    if (!a || !b || a.type !== textNode(doc, anchor.pid) || b.index <= a.index) return null;
    return [a.index, b.index];
  } catch {
    return null;
  }
}

function PageComments({
  doc,
  threads,
  viewer,
  linked,
  onLinkedShown,
  onShow,
}: {
  doc: Y.Doc;
  threads: ReturnType<typeof useThreads>;
  viewer: StoreViewer;
  linked: string | null;
  onLinkedShown: () => void;
  onShow: (pid: string, range: [number, number] | null) => void;
}) {
  const [filter, setFilter] = useState<'open' | 'resolved'>('open');
  const panel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const thread = linked ? threads.all.find((t) => t.id === linked) : undefined;
    if (!thread) return;
    const want = thread.resolvedAt ? 'resolved' : 'open';
    if (filter !== want) return setFilter(want);
    const el = panel.current?.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(thread.id)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    onLinkedShown();
  }, [linked, filter, threads.all, onLinkedShown]);
  const [, rerender] = useState(0);
  // A thread's range moves, or empties, as people type.
  useEffect(() => {
    const map = doc.get(PAGE_TEXT);
    const bump = () => rerender((n) => n + 1);
    map.observeDeep(bump);
    return () => map.unobserveDeep(bump);
  }, [doc]);
  const shown = threads.all.filter((t) => (filter === 'open' ? t.resolvedAt === null : t.resolvedAt !== null));

  return (
    <div className="flex flex-col" ref={panel}>
      <div className="flex items-center gap-1 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800" role="tablist" aria-label="Comment filter">
        {(['open', 'resolved'] as const).map((f) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            onClick={() => setFilter(f)}
            className={`rounded px-2.5 py-1 text-xs font-medium ${
              filter === f
                ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800'
            }`}
          >
            {f === 'open' ? 'Open' : 'Resolved'}
          </button>
        ))}
      </div>
      <div className="space-y-3 p-3">
        {shown.length === 0 && (
          <p className="text-sm text-neutral-700 dark:text-neutral-300">
            {filter === 'open' ? 'No open comments. Click text, select some, then Comment.' : 'No resolved comments.'}
          </p>
        )}
        {shown.map((t) => {
          const range = rangeOf(doc, t.anchor);
          return (
            <ThreadItem
              key={t.id}
              thread={t}
              orphaned={range === null}
              viewerId={viewer.id}
              versionId={threads.versionId}
              onChanged={() => void threads.refresh()}
              mayResolve={viewer.isOwner || t.comments[0]?.authorId === viewer.id}
              canReply={viewer.canComment}
              onShow={() => onShow(t.anchor.pid, range)}
              onReply={(body) => threads.reply(t.id, body)}
              onResolve={() => threads.resolve(t.id, t.resolvedAt === null)}
            />
          );
        })}
      </div>
    </div>
  );
}

function ThreadItem(props: {
  thread: PageThread;
  orphaned: boolean;
  viewerId: string;
  versionId: string;
  onChanged: () => void;
  mayResolve: boolean;
  canReply: boolean;
  onShow: () => void;
  onReply: (body: string) => Promise<void>;
  onResolve: () => Promise<void>;
}) {
  const { thread, orphaned } = props;
  const [reply, setReply] = useState('');
  const [error, setError] = useState<string | null>(null);
  const run = (action: Promise<void>, after?: () => void) =>
    action.then(() => (setError(null), after?.())).catch((e: Error) => setError(`${e.message} Try again.`));
  const quote = thread.anchor.quote.length > 60 ? `${thread.anchor.quote.slice(0, 60)}…` : thread.anchor.quote;
  return (
    <div data-thread-id={thread.id} data-orphaned={orphaned || undefined} className="rounded border border-neutral-300 p-2 dark:border-neutral-700">
      <button type="button" onClick={props.onShow} className="block min-h-6 w-full text-left text-xs text-neutral-700 hover:underline dark:text-neutral-300">
        “{quote}”
      </button>
      {orphaned && thread.resolvedAt === null && (
        <p className="mt-1 text-xs font-medium text-amber-800 dark:text-amber-300">Text removed. Resolve this thread when it no longer applies.</p>
      )}
      <div className="mt-1 text-xs">
        {commentRowModels(thread, props.viewerId, Date.now()).map((r, i) =>
          r.mode === 'deleted' ? (
            <DeletedCommentRow key={r.comment.id} comment={r.comment} isReply={i > 0} canUndo={r.canUndo} versionId={props.versionId} onChanged={props.onChanged} />
          ) : (
            <CommentRow
              key={r.comment.id}
              comment={r.comment}
              isReply={i > 0}
              isAuthor={r.comment.authorId === props.viewerId}
              versionId={props.versionId}
              onChanged={props.onChanged}
            />
          ),
        )}
      </div>
      <div className="mt-2 flex items-center gap-1">
        {props.canReply && thread.resolvedAt === null && (
          <input
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && reply.trim()) void run(props.onReply(reply.trim()), () => setReply(''));
            }}
            placeholder="Reply"
            aria-label="Reply"
            className="h-7 min-w-0 flex-1 rounded border border-neutral-400 bg-white px-2 text-sm text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100"
          />
        )}
        {props.mayResolve && (
          <button
            type="button"
            onClick={() => void run(props.onResolve())}
            className="h-7 rounded px-2 text-xs font-medium text-neutral-800 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {thread.resolvedAt === null ? 'Resolve' : 'Reopen'}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
