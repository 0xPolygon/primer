import { useEffect, useState, useSyncExternalStore } from 'react';
import { Thread, useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { CommentsExtension } from '@blocknote/core/comments';
import type { CommentHighlights } from './commentHighlights.ts';

type Filter = 'open' | 'resolved';

const QUOTE_MAX = 40;

/**
 * The document's comment threads. BlockNote's own sidebar finds a thread's
 * text from a comment mark in the document and calls every thread without one
 * orphaned; Primer anchors threads by relative position (commentHighlights.ts),
 * so this list asks that instead and shows the quote.
 */
export function CommentsPanel({ highlights }: { highlights: CommentHighlights }) {
  const threads = useThreads();
  const comments = useExtension(CommentsExtension);
  const { selectedThreadId } = useExtensionState(CommentsExtension);
  const [filter, setFilter] = useState<Filter>('open');
  // Re-render when a thread's place in the text changes.
  useSyncExternalStore(
    (cb) => highlights.subscribe(cb),
    () => highlights.ranges,
  );
  useEffect(() => highlights.select(selectedThreadId), [highlights, selectedThreadId]);

  const all = [...threads.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const shown = all.filter((t) => (filter === 'open' ? !t.resolved : t.resolved));

  return (
    <div className="flex h-full flex-col" data-comments-panel>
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
            {f === 'open' ? 'Open' : 'Resolved'} ({all.filter((t) => (f === 'open' ? !t.resolved : t.resolved)).length})
          </button>
        ))}
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {shown.length === 0 && (
          <p className="text-sm text-neutral-600 dark:text-neutral-400">
            {filter === 'open' ? 'No open comments. Select text to start one.' : 'No resolved comments.'}
          </p>
        )}
        {shown.map((thread) => {
          const orphaned = highlights.orphaned.has(thread.id);
          const quote = (thread.metadata as { quote?: string }).quote ?? '';
          return (
            <div key={thread.id} data-thread-id={thread.id} data-orphaned={orphaned || undefined}>
              {orphaned && !thread.resolved && (
                <p className="mb-1 text-xs font-medium text-amber-800 dark:text-amber-300">Text removed. Resolve this thread when it no longer applies.</p>
              )}
              <Thread
                thread={thread}
                selected={thread.id === selectedThreadId}
                orphaned={orphaned}
                referenceText={quote.length > QUOTE_MAX ? `${quote.slice(0, QUOTE_MAX)}…` : quote}
                onFocus={() => comments.selectThread(thread.id, false)}
                tabIndex={0}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
