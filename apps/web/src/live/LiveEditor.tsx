import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BlockNoteView } from '@blocknote/ariakit';
import { getDefaultReactSlashMenuItems, RenderInPortalElement, SuggestionMenuController, useCreateBlockNote } from '@blocknote/react';
import { combineByGroup, filterSuggestionItems } from '@blocknote/core';
import { VersioningSidebar } from '@blocknote/react/versioning';
import { SuggestionsExtension, YHubVersioningExtension, withCollaboration } from '@blocknote/core/y';
import { CommentsExtension } from '@blocknote/core/comments';
import type { VersioningController } from '@blocknote/core/extensions';
import { MAIN_TAB, PrimerBlocksContext, primerSchema, primerSlashItems, tabFragmentName, type PrimerBlockServices } from '@primer/blocks';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/ariakit/style.css';
import '@primer/blocks/blocks.css';
import './editorTheme.css';
import { ConnectionStatus } from './ConnectionStatus.tsx';
import { CommentsPanel } from './CommentsPanel.tsx';
import { TabStrip, useTabs } from './TabStrip.tsx';
import { CommentHighlights } from './commentHighlights.ts';
import { PrimerThreadStore, type StoreViewer } from './PrimerThreadStore.ts';
import { SuggestionBar } from './SuggestionBar.tsx';
import {
  branchDiffersOutside,
  createLiveConnection,
  createSuggestionConnection,
  fetchLiveInfo,
  type LiveConnection,
  type SuggestionConnection,
} from './liveConnection.ts';
import { DataTableView } from './DataTableView.tsx';
import { WidgetView } from './WidgetView.tsx';
import { LiveEnvContext } from './liveEnv.ts';
import { api } from '../lib/fetch.ts';
import type { ThreadsListResponse } from '@polygonlabs/primer-api-types';
import { useMentionableUsers } from '../queries/users.ts';

export type LiveEditorProps = {
  documentId: string;
  /** The version row live threads hang on (the document's latest version). */
  versionId: string;
  /** May this viewer type? Owners and editors only: everyone else's socket is read-only. */
  canWrite: boolean;
  viewer: StoreViewer & { name: string };
  theme: 'light' | 'dark';
  /** Told the document's connection as it opens and closes (the header's presence row reads its awareness). */
  onProvider?: (provider: LiveConnection['provider'] | null) => void;
};

type Panel = 'none' | 'comments' | 'history';

/**
 * How the viewer works on the document. `edit` types into the document itself
 * (read-only for people who may not edit it). `suggest` types proposals into
 * the suggestion branch, which anyone who can read may do. `review` shows the
 * proposals marked up in the text, for editors to accept or reject.
 */
type Mode = 'edit' | 'suggest' | 'review';

/** The live blocks the editor draws itself (the schema holds only their placeholders). */
const BLOCK_SERVICES: PrimerBlockServices = { WidgetView, DataTableView };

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
  const [slow, setSlow] = useState(false);
  const qc = useQueryClient();
  const { onProvider } = props;

  // A first sync that takes this long has probably failed: say so and offer a retry.
  useEffect(() => {
    if (synced) return;
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), 10_000);
    return () => clearTimeout(timer);
  }, [synced, attempt]);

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
  }, [props.documentId, attempt, qc, onProvider]);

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
      <div className="flex flex-col items-start gap-2 p-6 text-sm text-neutral-600 dark:text-neutral-400" role="status">
        {slow ? 'Still connecting. Check your connection, then try again.' : 'Connecting…'}
        {slow && (
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="rounded border border-neutral-400 px-3 py-1 text-sm text-neutral-800 dark:border-neutral-600 dark:text-neutral-200">
            Try again
          </button>
        )}
      </div>
    );
  }
  return <LiveEditorView live={live} {...props} />;
}

function LiveEditorView({ live, documentId, versionId, canWrite, viewer, theme }: LiveEditorProps & { live: LiveConnection }) {
  const [mode, setMode] = useState<Mode>('edit');
  const [panel, setPanel] = useState<Panel>('none');
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const [suggestion, setSuggestion] = useState<SuggestionConnection | null>(null);
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const tabs = useTabs(live.doc);
  const [selectedTab, setSelectedTab] = useState(MAIN_TAB);
  // A tab someone else deleted falls back to the first.
  const activeTab = tabs.some((t) => t.id === selectedTab) ? selectedTab : MAIN_TAB;

  // A comment link (#thread-<id>) to a thread on another tab opens that tab first.
  useEffect(() => {
    const linked = /^#thread-(.+)$/.exec(window.location.hash)?.[1];
    if (!linked) return;
    void api(`/api/versions/${versionId}/threads`)
      .then(async (res) => (res.ok ? ((await res.json()) as ThreadsListResponse) : null))
      .then((body) => {
        const anchor = body?.threads.find((t) => t.id === linked)?.anchor;
        // Unless the viewer picked a tab while this loaded.
        if (anchor?.type === 'live-range' && anchor.tab) setSelectedTab((current) => (current === MAIN_TAB ? anchor.tab! : current));
      })
      .catch(() => undefined);
  }, [versionId]);

  // The suggestion branch is opened on first use and kept while the viewer
  // moves between suggesting and reviewing; leaving both closes it.
  const suggesting = mode !== 'edit';
  useEffect(() => {
    if (!suggesting) return;
    let cancelled = false;
    let created: SuggestionConnection | null = null;
    setSuggestError(null);
    createSuggestionConnection(live.info, live, viewer.id)
      .then((c) => {
        if (cancelled) c.destroy();
        else {
          created = c;
          setSuggestion(c);
        }
      })
      .catch((e: Error) => !cancelled && setSuggestError(e.message));
    return () => {
      cancelled = true;
      setSuggestion(null);
      created?.destroy();
    };
  }, [live, viewer.id, suggesting, attempt]);

  const chooseMode = (next: Mode) => {
    setMode(next);
    if (next !== 'edit' && panel === 'history') setPanel('none');
  };

  const tab = (active: boolean) =>
    `min-h-11 rounded px-2.5 py-1 text-xs font-medium sm:min-h-0 ${
      active
        ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
        : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800'
    }`;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-live-editor={documentId} data-mode={mode}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-neutral-200 px-3 py-1.5 dark:border-neutral-800 sm:px-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <ConnectionStatus provider={live.provider} />
          <div role="group" aria-label="How you work on this document" className="flex items-center gap-1">
            <button type="button" className={tab(mode === 'edit')} aria-pressed={mode === 'edit'} onClick={() => chooseMode('edit')}>
              {canWrite ? 'Editing' : 'Viewing'}
            </button>
            <button type="button" className={tab(mode === 'suggest')} aria-pressed={mode === 'suggest'} onClick={() => chooseMode('suggest')}>
              Suggesting
            </button>
            <button type="button" className={tab(mode === 'review')} aria-pressed={mode === 'review'} onClick={() => chooseMode('review')}>
              Reviewing
            </button>
          </div>
        </div>
        <PanelTabs panel={panel} setPanel={setPanel} historyAvailable={mode === 'edit'} tab={tab} />
      </div>
      <TabStrip doc={live.doc} tabs={tabs} active={activeTab} onSelect={setSelectedTab} canWrite={canWrite && mode === 'edit'} />
      {!canWrite && mode === 'edit' && (
        <p className="border-b border-neutral-200 px-3 py-1.5 text-xs text-neutral-700 dark:border-neutral-800 dark:text-neutral-300 sm:px-4">
          {viewer.canComment
            ? 'Only the owner and editors change this document. Choose Suggesting to propose a change, or select text to comment.'
            : 'Only the owner and editors change this document. Choose Suggesting to propose a change.'}
        </p>
      )}
      {suggesting && suggestError ? (
        <div className="flex flex-1 flex-col items-start gap-2 p-6" role="alert">
          <p className="text-sm text-red-700 dark:text-red-400">Could not open the suggestions. {suggestError}</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="rounded border border-neutral-400 px-3 py-1 text-sm dark:border-neutral-600">
            Try again
          </button>
        </div>
      ) : suggesting && !suggestion ? (
        <div className="p-6 text-sm text-neutral-600 dark:text-neutral-400" role="status">
          Opening suggestions…
        </div>
      ) : (
        <EditorPane
          key={`${suggesting ? 'suggestions' : 'document'}:${activeTab}`}
          documentId={documentId}
          live={live}
          activeTab={activeTab}
          suggestion={suggesting ? suggestion : null}
          mode={mode}
          versionId={versionId}
          canWrite={canWrite}
          viewer={viewer}
          theme={theme}
          panel={panel}
          setPanel={setPanel}
          panelEl={panelEl}
          setPanelEl={setPanelEl}
        />
      )}
    </div>
  );
}

function PanelTabs({
  panel,
  setPanel,
  historyAvailable,
  tab,
}: {
  panel: Panel;
  setPanel: (p: Panel) => void;
  historyAvailable: boolean;
  tab: (active: boolean) => string;
}) {
  return (
    <div className="flex items-center gap-1">
      <button type="button" className={tab(panel === 'comments')} aria-pressed={panel === 'comments'} onClick={() => setPanel(panel === 'comments' ? 'none' : 'comments')}>
        Comments
      </button>
      {historyAvailable && (
        <button type="button" className={tab(panel === 'history')} aria-pressed={panel === 'history'} onClick={() => setPanel(panel === 'history' ? 'none' : 'history')}>
          History
        </button>
      )}
    </div>
  );
}

type EditorPaneProps = Pick<LiveEditorProps, 'documentId' | 'versionId' | 'canWrite' | 'viewer' | 'theme'> & {
  live: LiveConnection;
  /** The tab shown: one editor per tab, bound to that tab's fragment. */
  activeTab: string;
  /** Set in suggesting and reviewing: the branch and its renderer against main. */
  suggestion: SuggestionConnection | null;
  mode: Mode;
  panel: Panel;
  setPanel: (p: Panel) => void;
  panelEl: HTMLDivElement | null;
  setPanelEl: (el: HTMLDivElement | null) => void;
};

/** The editor itself. Remounted (keyed by the parent) when it moves between the document and its suggestions. */
function EditorPane({ documentId, live, activeTab, suggestion, mode, versionId, canWrite, viewer, theme, panel, setPanel, panelEl, setPanelEl }: EditorPaneProps) {
  const store = useMemo(() => new PrimerThreadStore(versionId, viewer, activeTab), [versionId, viewer, activeTab]);
  const highlights = useMemo(
    () => new CommentHighlights(store, (id) => {
      setPanel('comments');
      editorRef.current?.getExtension(CommentsExtension)?.selectThread(id, false);
    }),
    [store],
  );
  // Set once the editor exists (the highlight click handler needs it).
  const editorRef = useMemo(() => ({ current: null as ReturnType<typeof useCreateBlockNote> | null }), []);

  // Comment and suggestion authors, people and agents, by the names Primer gives them.
  const resolveUsers = useMemo(
    () => async (ids: string[]) => {
      const names = await store.resolveNames(ids.filter((id) => id !== viewer.id));
      return ids.map((id) => ({ id, username: id === viewer.id ? viewer.name : names.get(id)!, avatarUrl: '' }));
    },
    [store, viewer.id, viewer.name],
  );

  const editor = useCreateBlockNote(
    withCollaboration({
      schema: primerSchema,
      collaboration: {
        provider: live.provider,
        fragment: live.doc.get(tabFragmentName(activeTab)),
        user: { id: viewer.id, name: viewer.name, color: colourFor(viewer.id) },
        resolveUsers,
        ...(suggestion ? { suggestionDoc: suggestion.doc, renderer: suggestion.renderer } : {}),
      },
      extensions: [
        // Version history is of the document itself, not of its suggestions.
        ...(suggestion ? [] : [YHubVersioningExtension({ ...live.history, activityParams: { limit: '50' } })]),
        CommentsExtension({ threadStore: store, resolveUsers }),
        highlights.extension(),
      ],
    }),
    [live, suggestion, store, highlights, activeTab],
  );
  editorRef.current = editor;
  const mentionable = useMentionableUsers().data;
  useEffect(() => {
    store.mentionable = mentionable ?? [];
  }, [store, mentionable]);
  useEffect(() => {
    store.editor = editor;
    store.main = suggestion ? live.doc : null;
    // A comment link (#thread-<id>, as notifications send) opens that thread.
    const linked = /^#thread-(.+)$/.exec(window.location.hash)?.[1];
    void store.refresh().then(() => {
      if (!linked || !store.anchorOf(linked)) return;
      setPanel('comments');
      editor.getExtension(CommentsExtension)?.selectThread(linked, true);
    });
    const timer = setInterval(() => void store.refresh(), THREAD_POLL_MS);
    return () => clearInterval(timer);
  }, [store, editor, suggestion, live]);

  // Suggesting writes to the branch; reviewing shows the branch marked up
  // against the document, with no typing.
  useEffect(() => {
    if (!suggestion) return;
    const suggestions = editor.getExtension(SuggestionsExtension);
    if (mode === 'suggest') suggestions?.enableSuggestions();
    else suggestions?.viewSuggestions();
  }, [editor, suggestion, mode]);

  // The parent owns which panel is open; the history sidebar also needs opening and closing here.
  useEffect(() => {
    const versioning = editor.getExtension<VersioningController>('versioning');
    if (panel === 'history') versioning?.open();
    else versioning?.close();
  }, [editor, panel]);

  const editable = mode === 'suggest' || (mode === 'edit' && canWrite && panel !== 'history');
  // Widget labels and data tables write to the document itself: editors in editing mode only.
  const env = useMemo(
    () => ({ documentId, doc: live.doc, canWrite: mode === 'edit' && canWrite && panel !== 'history', theme }),
    [documentId, live.doc, mode, canWrite, panel, theme],
  );

  return (
    <>
      {mode === 'review' && suggestion && (
        <SuggestionBar
          editor={editor}
          canAccept={canWrite}
          elsewhere={() => branchDiffersOutside(live.doc, suggestion.doc, tabFragmentName(activeTab))}
        />
      )}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto py-4">
          <LiveEnvContext.Provider value={env}>
          <PrimerBlocksContext.Provider value={BLOCK_SERVICES}>
          <BlockNoteView editor={editor} theme={theme} editable={editable} slashMenu={false}>
            <SuggestionMenuController
              triggerCharacter="/"
              getItems={async (query) => filterSuggestionItems(combineByGroup(getDefaultReactSlashMenuItems(editor), primerSlashItems(editor)), query)}
            />
            {panelEl && panel !== 'none' && (
              <RenderInPortalElement target={panelEl}>
                {panel === 'history' ? (
                  <VersioningSidebar onClose={() => setPanel('none')} />
                ) : (
                  <CommentsPanel highlights={highlights} />
                )}
              </RenderInPortalElement>
            )}
          </BlockNoteView>
          </PrimerBlocksContext.Provider>
          </LiveEnvContext.Provider>
        </div>
        {panel !== 'none' && <aside ref={(el) => setPanelEl(el as HTMLDivElement | null)} aria-label={panel === 'history' ? 'Version history' : 'Comments'} className="w-full shrink-0 overflow-y-auto border-l sm:w-80 border-neutral-200 dark:border-neutral-800" />}
      </div>
    </>
  );
}
