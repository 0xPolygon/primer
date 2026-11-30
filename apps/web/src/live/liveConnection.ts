import * as Y from '@y/y';
import { WebsocketProvider } from '@y/websocket';

/** What `GET /api/documents/:id/live` returns. */
export type LiveInfo = { wsUrl: string; room: string; historyUrl: string };

/** The Y.XmlFragment BlockNote's blocks live in, in every live document's room (the name Lane C's server transforms use). */
export const LIVE_FRAGMENT = 'prosemirror';

export type LiveConnection = {
  doc: Y.Doc;
  provider: WebsocketProvider;
  /** The history routes BlockNote's version sidebar calls. */
  history: { baseUrl: string; org: string; docId: string; headers: Record<string, string> };
  destroy(): void;
};

export async function fetchLiveInfo(documentId: string, fetcher: typeof fetch = fetch): Promise<LiveInfo> {
  const res = await fetcher(`/api/documents/${encodeURIComponent(documentId)}/live`, {
    headers: { 'X-Primer-Csrf': '1' },
  });
  if (!res.ok) throw new Error(`live connection refused: ${res.status}`);
  return (await res.json()) as LiveInfo;
}

/** A relative `/hub/...` URL is the page's own origin; `http(s)` becomes `ws(s)` for the socket. */
function absolute(url: string, socket: boolean): string {
  const resolved = new URL(url, window.location.href);
  if (socket) resolved.protocol = resolved.protocol === 'https:' || resolved.protocol === 'wss:' ? 'wss:' : 'ws:';
  return resolved.toString().replace(/\/$/, '');
}

/**
 * One document's connection: a Y.Doc synced to its y/hub room over
 * `@y/websocket`, authenticated by the page's session cookie. A room is
 * `<org>/<documentId>`; the history routes take the two halves.
 */
export function createLiveConnection(info: LiveInfo): LiveConnection {
  const doc = new Y.Doc();
  // No cross-tab BroadcastChannel: every tab syncs through y/hub, whose
  // permissions decide what a socket may write.
  const provider = new WebsocketProvider(absolute(info.wsUrl, true), info.room, doc, { disableBc: true });
  const slash = info.room.indexOf('/');
  return {
    doc,
    provider,
    // Restoring a version posts to Primer (routes/live.ts), which wants the CSRF header.
    history: { baseUrl: absolute(info.historyUrl, false), org: info.room.slice(0, slash), docId: info.room.slice(slash + 1), headers: { 'X-Primer-Csrf': '1' } },
    destroy() {
      provider.destroy();
      doc.destroy();
    },
  };
}
