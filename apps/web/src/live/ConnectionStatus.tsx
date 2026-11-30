import { useEffect, useState } from 'react';
import type { WebsocketProvider } from '@y/websocket';
import { connectionView, OFFLINE_AFTER_MS, UNSAVED_AFTER_MS } from './connectionState.ts';

type Status = 'connecting' | 'connected' | 'disconnected';

/**
 * Whether edits reach the server, always shown in the document header:
 * "Live", "Reconnecting…" while the socket is down, "Offline" once it has been
 * down for ten seconds, "Unsaved changes" when the server hasn't acknowledged
 * changes for more than five seconds (both saying what to do), and "No access" when the server closed
 * the connection for good (access removed).
 */
export function ConnectionStatus({ provider }: { provider: WebsocketProvider }) {
  const [status, setStatus] = useState<Status>(provider.wsconnected ? 'connected' : 'connecting');
  const [downSince, setDownSince] = useState<number | null>(null);
  const [closedForGood, setClosedForGood] = useState(false);
  const [unsyncedSince, setUnsyncedSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const onStatus = ({ status: next }: { status: Status }) => {
      setStatus(next);
      setDownSince((since) => (next === 'connected' ? null : (since ?? Date.now())));
    };
    const onClosed = () => setClosedForGood(true);
    const onSyncStatus = ({ localUpdatesSynced }: { localUpdatesSynced: boolean }) =>
      setUnsyncedSince((since) => (localUpdatesSynced ? null : (since ?? Date.now())));
    provider.on('status', onStatus);
    provider.on('closed', onClosed);
    provider.on('sync-status', onSyncStatus);
    return () => {
      provider.off('status', onStatus);
      provider.off('closed', onClosed);
      provider.off('sync-status', onSyncStatus);
    };
  }, [provider]);

  // Re-evaluate once a threshold passes.
  useEffect(() => {
    if (unsyncedSince === null) return;
    const timer = setTimeout(() => setNow(Date.now()), UNSAVED_AFTER_MS + 50);
    return () => clearTimeout(timer);
  }, [unsyncedSince]);
  useEffect(() => {
    if (downSince === null) return;
    const timer = setTimeout(() => setNow(Date.now()), OFFLINE_AFTER_MS + 50);
    return () => clearTimeout(timer);
  }, [downSince]);

  const view = connectionView({ status, closedForGood, unsyncedSince, downSince, now: Math.max(now, Date.now()) });
  const warn = view.kind === 'reconnecting' || view.kind === 'unsaved';
  const tone = view.kind === 'ok' ? 'text-neutral-600 dark:text-neutral-300' : warn ? 'text-amber-800 dark:text-amber-300' : 'text-red-700 dark:text-red-400';
  const dot = view.kind === 'ok' ? 'bg-emerald-600' : warn ? 'animate-pulse bg-amber-600' : 'bg-red-600';
  const label = {
    ok: 'Live',
    reconnecting: 'Reconnecting…',
    offline: 'Offline. Edits sync when you reconnect',
    unsaved: 'Unsaved changes. Keep this tab open',
    forbidden: 'No access to this document',
  }[view.kind];
  return (
    <div role="status" data-connection={view.kind} className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium ${tone}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
