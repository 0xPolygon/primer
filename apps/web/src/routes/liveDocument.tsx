import { lazy, Suspense, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useDocument, useEditDocument, useDeleteDocument } from '../queries/documents.ts';
import { useVersionsQuery } from '../queries/versions.ts';
import { useMe } from '../queries/me.ts';
import { useDocumentTitle } from '../lib/useDocumentTitle.ts';
import { useTheme } from '../lib/useTheme.ts';
import { canEditDoc, canSubmitEventsDoc } from '../lib/docCapabilities.ts';
import { EditableField } from '../components/EditableField.tsx';
import { PrivateLockIcon } from '../components/PrivateLockIcon.tsx';
import { ShareModal } from '../components/ShareModal.tsx';
import { PresenceRow } from '../live/Presence.tsx';
import type { LiveConnection } from '../live/liveConnection.ts';

// BlockNote and Yjs are large and only live documents need them.
const LiveEditor = lazy(() => import('../live/LiveEditor.tsx'));
const LivePage = lazy(() => import('../live/LivePage.tsx'));

/**
 * A live document: edited in the browser by several people at once, with
 * version history and comments on the text. Immutable documents never reach
 * this page (routes/document.tsx).
 */
export function LiveDocumentPage({ docId }: { docId: string }) {
  const navigate = useNavigate();
  const docQuery = useDocument(docId);
  // Live threads hang on version 1 (the live text); later versions are frozen exports.
  const liveVersionId = useVersionsQuery(docId).data?.versions.find((v) => v.versionNumber === 1)?.id;
  const me = useMe();
  const editDoc = useEditDocument(docId);
  const deleteDoc = useDeleteDocument(docId);
  const { effective: theme } = useTheme();
  const [showShare, setShowShare] = useState(false);
  const [provider, setProvider] = useState<LiveConnection['provider'] | null>(null);
  useDocumentTitle(docQuery.data?.document.title);

  const viewer = useMemo(
    () =>
      me.data && docQuery.data
        ? {
            id: me.data.id,
            name: me.data.displayName,
            isOwner: docQuery.data.myRole === 'owner',
            canComment: true,
          }
        : null,
    [me.data, docQuery.data?.myRole],
  );

  if (docQuery.isError) {
    return <p className="p-6 text-sm text-neutral-700 dark:text-neutral-300">This document does not exist, or you cannot open it.</p>;
  }
  if (!docQuery.data || !viewer || !liveVersionId) {
    return <p className="p-6 text-sm text-neutral-600 dark:text-neutral-400">Loading…</p>;
  }

  const { document, myRole } = docQuery.data;
  const canEdit = canEditDoc(myRole);

  return (
    <div className="flex h-[calc(100vh-60px)] flex-col">
      <header className="flex items-start justify-between gap-3 border-b border-neutral-200 px-3 pb-2 pt-1 dark:border-neutral-800 sm:px-4">
        <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          <Link to="/" className="inline-flex min-h-11 items-center text-xs text-neutral-600 hover:text-neutral-900 sm:min-h-0 dark:text-neutral-400 dark:hover:text-neutral-100">
            ← Library
          </Link>
          <div className="flex min-w-0 items-center gap-2">
            {document.visibility === 'private' && <PrivateLockIcon className="h-4 w-4 shrink-0 text-purple-700 dark:text-purple-400" />}
            <EditableField
              value={document.title}
              placeholder="Add a title"
              canEdit={canEdit}
              displayClassName="text-lg md:text-xl font-semibold line-clamp-2 md:line-clamp-none"
              maxLength={200}
              ariaLabel="Document title"
              onSave={async (next) => {
                if (next === null || next.trim().length === 0) throw new Error('Title cannot be empty');
                await editDoc.mutateAsync({ title: next });
              }}
            />
          </div>
          <span className="text-xs text-neutral-600 dark:text-neutral-400">{document.uploaderDisplayName}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <PresenceRow documentId={docId} provider={provider} viewerId={viewer.id} />
          {myRole === 'owner' && (
            <button
              type="button"
              onClick={async () => {
                if (!window.confirm('Delete this document? You can restore it for 30 days.')) return;
                await deleteDoc.mutateAsync();
                navigate('/');
              }}
              className="h-11 rounded px-3 text-xs font-medium text-neutral-700 hover:bg-neutral-100 sm:h-8 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              Delete
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowShare(true)}
            className="h-11 rounded bg-neutral-900 px-3 text-xs font-medium text-white hover:bg-neutral-800 sm:h-8 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            Share
          </button>
        </div>
      </header>
      <Suspense fallback={<p className="p-6 text-sm text-neutral-600 dark:text-neutral-400">Loading editor…</p>}>
        {document.format === 'html' ? (
          <LivePage
            documentId={docId}
            documentTitle={document.title}
            canWrite={canEdit}
            canRespond={canSubmitEventsDoc(myRole)}
            viewer={viewer}
            theme={theme}
            onProvider={setProvider}
          />
        ) : (
          <LiveEditor documentId={docId} versionId={liveVersionId} canWrite={canEdit} viewer={viewer} theme={theme} onProvider={setProvider} />
        )}
      </Suspense>
      {showShare && <ShareModal open docId={docId} onClose={() => setShowShare(false)} />}
    </div>
  );
}
