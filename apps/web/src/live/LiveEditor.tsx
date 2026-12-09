import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BlockNoteView } from '@blocknote/ariakit';
import { RenderInPortalElement, useCreateBlockNote, useExtension } from '@blocknote/react';
import { VersioningSidebar } from '@blocknote/react/versioning';
import { YHubVersioningExtension, withCollaboration } from '@blocknote/core/y';
import { CommentsExtension } from '@blocknote/core/comments';
import type { VersioningController } from '@blocknote/core/extensions';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/ariakit/style.css';
import './editorTheme.css';
import { ConnectionStatus } from './ConnectionStatus.tsx';
import { CommentsPanel } from './CommentsPanel.tsx';
import { CommentHighlights } from './commentHighlights.ts';
import { PrimerThreadStore, type StoreViewer } from './PrimerThreadStore.ts';
import { LIVE_FRAGMENT, createLiveConnection, fetchLiveInfo, type LiveConnection } from './liveConnection.ts';
import { useMentionableUsers } from '../queries/users.ts';

export type LiveEditorProps = {
  documentId: string;
  /** The version row live threads hang on (the document's latest version). */
  versionId: string;
  /** May this viewer type? Owners and editors only: everyone else's socket is read-only. */
  canWrite: boolean;
  viewer: StoreViewer & { name: string };
  theme: 'light' | 'dark';
};

type Panel = 'none' | 'comments' | 'history';

/** Threads change on the server without a socket event; the list is re-read this often. */
const THREAD_POLL_MS = 15_000;

/** A person's cursor colour: the same id always gets the same one. */
function colourFor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 70% 40%)`;
}

/**
 * A live document in BlockNote, synced with y/hub. The editor is created only
 * after the first sync, so it adopts the room's content instead of writing a
 * competing initial block.
 */
export default function LiveEditor(props: LiveEditorProps) {
  const [live, setLive] = useState<LiveConnection | null>(null);
  const [synced, setSynced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const qc = useQueryClient();

  // One effect makes and tears down the connection, so a remount (React runs
  // effects twice in development) never reuses a destroyed provider.
  useEffect(() => {
    let cancelled = false;
    let created: LiveConnection | null = null;
    setError(null);
    fetchLiveInfo(props.documentId)
      .then((info) => {
        if (cancelled) return;
        created = createLiveConnection(info);
        created.provider.on('sync', (state: boolean) => state && setSynced(true));
        // y/hub closes with 4401 whenever this person's access changes (a role
        // change too). Still allowed: reload the role and reconnect at the new
        // level. Lost: show the error, so nothing is typed into a dead editor.
        created.provider.on('closed', (event: { code: number }) => {
          if (event.code !== 4401 || cancelled) return;
          // The role comes back before the editor does, so it never opens at the old level.
          fetchLiveInfo(props.documentId)
            .then(() => qc.refetchQueries({ queryKey: ['document', props.documentId] }))
            .then(() => !cancelled && setAttempt((n) => n + 1))
            .catch((e: Error) => !cancelled && setError(e.message));
        });
        if (created.provider.synced) setSynced(true);
        setLive(created);
      })
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
      setSynced(false);
      setLive(null);
      created?.destroy();
    };
  }, [props.documentId, attempt, qc]);

  if (error) {
    return (
      <div className="flex flex-1 flex-col items-start gap-2 p-6" role="alert">
        <p className="text-sm text-red-700 dark:text-red-400">Could not open this document for editing. {error}</p>
        <button
          type="button"
          // The role may have changed since the editor opened: reload it before reconnecting.
          onClick={() => void qc.refetchQueries({ queryKey: ['document', props.documentId] }).then(() => setAttempt((n) => n + 1))}
          className="rounded border border-neutral-400 px-3 py-1 text-sm dark:border-neutral-600">
          Try again
        </button>
      </div>
    );
  }
  if (!live || !synced) {
    return (
      <div className="p-6 text-sm text-neutral-600 dark:text-neutral-400" role="status">
        Connecting…
      </div>
    );
  }
  return <LiveEditorView live={live} {...props} />;
}

function LiveEditorView({ live, documentId, versionId, canWrite, viewer, theme }: LiveEditorProps & { live: LiveConnection }) {
  const [panel, setPanel] = useState<Panel>('none');
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);

  const store = useMemo(() => new PrimerThreadStore(versionId, viewer), [versionId, viewer]);
  const highlights = useMemo(
    () => new CommentHighlights(store, (id) => {
      setPanel('comments');
      editorRef.current?.getExtension(CommentsExtension)?.selectThread(id, false);
    }),
    [store],
  );
  // Set once the editor exists (the highlight click handler needs it).
  const editorRef = useMemo(() => ({ current: null as ReturnType<typeof useCreateBlockNote> | null }), []);

  const resolveUsers = useMemo(
    () => async (ids: string[]) =>
      ids.map((id) => ({ id, username: id === viewer.id ? viewer.name : (store.names.get(id) ?? id), avatarUrl: '' })),
    [store, viewer.id, viewer.name],
  );

  const editor = useCreateBlockNote(
    withCollaboration({
      collaboration: {
        provider: live.provider,
        fragment: live.doc.get(LIVE_FRAGMENT),
        user: { id: viewer.id, name: viewer.name, color: colourFor(viewer.id) },
        resolveUsers,
      },
      extensions: [
        YHubVersioningExtension({ ...live.history, activityParams: { limit: '50' } }),
        CommentsExtension({ threadStore: store, resolveUsers }),
        highlights.extension(),
      ],
    }),
    [live, store, highlights],
  );
  editorRef.current = editor;
  const mentionable = useMentionableUsers().data;
  useEffect(() => {
    store.mentionable = mentionable ?? [];
  }, [store, mentionable]);
  useEffect(() => {
    store.editor = editor;
    // A comment link (#thread-<id>, as notifications send) opens that thread.
    const linked = /^#thread-(.+)$/.exec(window.location.hash)?.[1];
    void store.refresh().then(() => {
      if (!linked || !store.anchorOf(linked)) return;
      setPanel('comments');
      editor.getExtension(CommentsExtension)?.selectThread(linked, true);
    });
    const timer = setInterval(() => void store.refresh(), THREAD_POLL_MS);
    return () => clearInterval(timer);
  }, [store, editor]);

  const openPanel = (next: Panel) => {
    const versioning = editor.getExtension<VersioningController>('versioning');
    if (next === 'history') versioning?.open();
    else if (panel === 'history') versioning?.close();
    setPanel(next === panel ? 'none' : next);
  };

  const tab = (active: boolean) =>
    `rounded px-2.5 py-1 text-xs font-medium ${
      active
        ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
        : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800'
    }`;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-live-editor={documentId}>
      <div className="flex items-center justify-between gap-3 border-b border-neutral-200 px-3 py-1.5 dark:border-neutral-800 sm:px-4">
        <ConnectionStatus provider={live.provider} />
        <div className="flex items-center gap-1">
          <button type="button" className={tab(panel === 'comments')} aria-pressed={panel === 'comments'} onClick={() => openPanel('comments')}>
            Comments
          </button>
          <button type="button" className={tab(panel === 'history')} aria-pressed={panel === 'history'} onClick={() => openPanel('history')}>
            History
          </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto py-4">
          <BlockNoteView editor={editor} theme={theme} editable={canWrite && panel !== 'history'}>
            {panelEl && panel !== 'none' && (
              <RenderInPortalElement target={panelEl}>
                {panel === 'history' ? (
                  <VersioningSidebar onClose={() => openPanel('none')} />
                ) : (
                  <CommentsPanel highlights={highlights} />
                )}
              </RenderInPortalElement>
            )}
          </BlockNoteView>
        </div>
        {panel !== 'none' && <aside ref={(el) => setPanelEl(el as HTMLDivElement | null)} aria-label={panel === 'history' ? 'Version history' : 'Comments'} className="w-80 shrink-0 overflow-y-auto border-l border-neutral-200 dark:border-neutral-800" />}
      </div>
    </div>
  );
}
