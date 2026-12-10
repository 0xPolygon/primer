import * as Y from '@y/y';
import { WebsocketProvider } from '@y/websocket';
import { MAIN_TAB, tabFragmentName } from '@primer/blocks';

/** What `GET /api/documents/:id/live` returns. */
export type LiveInfo = { wsUrl: string; room: string; historyUrl: string };

/** The Y.XmlFragment of the first tab's blocks (BlockNote's default); other tabs: `tabFragmentName`. */
export const LIVE_FRAGMENT = tabFragmentName(MAIN_TAB);

export type LiveConnection = {
  info: LiveInfo;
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
    info,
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

/** The y/hub branch all suggestions of a document live on (the API's SUGGESTION_BRANCH). */
export const SUGGESTION_BRANCH = 'suggestions';

/** Origin of the copy of main's newer content that a suggestion doc takes in; it is nobody's suggestion. */
const REBASE_ORIGIN = 'primer-rebase';

/**
 * The suggestion branch of one document, rendered against main. `renderer`
 * diffs main (its previous doc) and this branch (its next doc): what only the
 * branch holds is a suggestion. Whoever makes one is recorded in
 * `attributions`, which the renderer reads: your own edits as you type, other
 * people's and agents' from y/hub's changeset (see refreshAttributions).
 */
export type SuggestionConnection = {
  doc: Y.Doc;
  provider: WebsocketProvider;
  renderer: Y.DiffRenderer;
  destroy(): void;
};

/** Resolves once the provider has done its initial sync, or rejects when it can't. */
function whenSynced(provider: WebsocketProvider, ms = 15_000): Promise<void> {
  if (provider.synced) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.off('sync', onSync);
      reject(new Error('could not open the suggestions for this document'));
    }, ms);
    const onSync = (state: boolean) => {
      if (!state) return;
      clearTimeout(timer);
      provider.off('sync', onSync);
      resolve();
    };
    provider.on('sync', onSync);
  });
}

/** y/hub's record of who wrote what on the branch, as a content map ready to merge. */
async function fetchBranchAttributions(info: LiveInfo, signal?: AbortSignal): Promise<Y.ContentMap | null> {
  const slash = info.room.indexOf('/');
  const org = info.room.slice(0, slash);
  const docId = info.room.slice(slash + 1);
  // y/hub caches API responses for ten seconds per query; a `to` far in the
  // future that differs on every call is the same answer, uncached.
  const to = Date.now() + 365 * 24 * 3600 * 1000;
  const url = `${absolute(info.historyUrl, false)}/changeset/v1/${org}/${docId}?branch=${SUGGESTION_BRANCH}&from=0&to=${to}&attributions=true`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, credentials: 'same-origin', signal });
  if (!res.ok) return null;
  const body = (await res.json()) as { attributions?: string };
  if (!body.attributions) return null;
  const bytes = Uint8Array.from(atob(body.attributions), (c) => c.charCodeAt(0));
  return Y.decodeContentMap(bytes);
}

/**
 * Opens the suggestion branch against `main` and builds the renderer.
 *
 * The renderer only sees changes made after it exists plus the difference at
 * that moment, so the branch must first hold everything main holds: a branch
 * nobody wrote to is empty and takes main whole, and one that fell behind takes
 * what main gained. Identical Yjs structs merge to themselves, so every browser
 * doing this at once is harmless.
 */
export async function createSuggestionConnection(info: LiveInfo, main: LiveConnection, userId: string): Promise<SuggestionConnection> {
  const doc = new Y.Doc({ isSuggestionDoc: true });
  const provider = new WebsocketProvider(absolute(info.wsUrl, true), info.room, doc, { params: { branch: SUGGESTION_BRANCH } });
  const attributions = Y.createContentMap();
  const controller = new AbortController();
  let renderer: Y.DiffRenderer | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;

  /**
   * Takes in y/hub's record of who wrote what. The renderer reads its map as
   * changes arrive, and a remote change arrives before its author can be asked,
   * so what the renderer already shows is re-attributed here and re-rendered.
   */
  const refreshAttributions = async () => {
    const known = await fetchBranchAttributions(info, controller.signal).catch(() => null);
    if (!known || controller.signal.aborted) return;
    const fresh = { inserts: Y.diffIdMap(known.inserts, attributions.inserts), deletes: Y.diffIdMap(known.deletes, attributions.deletes) };
    Y.insertIntoIdMap(attributions.inserts, fresh.inserts);
    Y.insertIntoIdMap(attributions.deletes, fresh.deletes);
    if (!renderer) return;
    const inserts = Y.intersectMaps(fresh.inserts, Y.createIdSetFromIdMap(renderer.inserts));
    const deletes = Y.intersectMaps(fresh.deletes, Y.createIdSetFromIdMap(renderer.deletes));
    Y.insertIntoIdMap(renderer.inserts, inserts);
    Y.insertIntoIdMap(renderer.deletes, deletes);
    const changed = Y.mergeIdSets([Y.createIdSetFromIdMap(inserts), Y.createIdSetFromIdMap(deletes)]);
    if (!changed.isEmpty()) renderer.emit('change', [changed, 'attributions', false]);
    // Changes y/hub has not attributed yet: ask again shortly, a few times.
    const shown = Y.mergeIdSets([Y.createIdSetFromIdMap(renderer.inserts), Y.createIdSetFromIdMap(renderer.deletes)]);
    const known2 = Y.mergeIdSets([Y.createIdSetFromIdMap(attributions.inserts), Y.createIdSetFromIdMap(attributions.deletes)]);
    if (!Y.diffIdSet(shown, known2).isEmpty() && retries++ < 5) scheduleRefresh(1_500);
  };
  const scheduleRefresh = (ms: number) => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refreshAttributions(), ms);
  };

  const stop = () => {
    clearTimeout(refreshTimer);
    controller.abort();
    provider.destroy();
    doc.destroy();
  };
  try {
    await whenSynced(provider);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(main.doc, Y.encodeStateVector(doc)), REBASE_ORIGIN);
    // Recorded before the renderer's observers run, so the first render has the author.
    doc.on('beforeObserverCalls', (tr: { local: boolean; insertSet: Y.IdSet; deleteSet: Y.IdSet }) => {
      if (!tr.local) return;
      if (!tr.insertSet.isEmpty()) Y.insertIntoIdMap(attributions.inserts, Y.createIdMapFromIdSet(tr.insertSet, [Y.createContentAttribute('insert', userId)]));
      if (!tr.deleteSet.isEmpty()) Y.insertIntoIdMap(attributions.deletes, Y.createIdMapFromIdSet(tr.deleteSet, [Y.createContentAttribute('delete', userId)]));
    });
    await refreshAttributions();
    renderer = Y.createDiffRenderer(main.doc, doc, { attributions });
    // Other people's and agents' later suggestions arrive over the socket;
    // y/hub learns their author a moment after the change itself.
    doc.on('update', (_update: Uint8Array, origin: unknown, _doc: Y.Doc, tr: { local: boolean }) => {
      if (tr.local || origin === REBASE_ORIGIN) return;
      retries = 0;
      scheduleRefresh(700);
    });
    // The first fetch can race y/hub's own bookkeeping of the newest changes.
    scheduleRefresh(2_000);
    const made = renderer;
    return { doc, provider, renderer: made, destroy: () => { made.destroy(); stop(); } };
  } catch (err) {
    stop();
    throw err;
  }
}

/**
 * Whether the suggestion branch holds suggestions anywhere but the fragment
 * `shown` (the open tab's text): another tab, the tab list, widget labels or
 * any other root of the document. The branch first takes in what the
 * document gained meanwhile (as when it opens), so only suggestions differ.
 */
export function branchDiffersOutside(main: Y.Doc, branch: Y.Doc, shown: string): boolean {
  Y.applyUpdate(branch, Y.encodeStateAsUpdate(main, Y.encodeStateVector(branch)), REBASE_ORIGIN);
  const names = new Set([...main.share.keys(), ...branch.share.keys()]);
  names.delete(shown);
  for (const name of names) {
    // The deep delta carries formatting and attributes, which toJSON leaves out.
    if (JSON.stringify(main.get(name).toDeltaDeep()) !== JSON.stringify(branch.get(name).toDeltaDeep())) return true;
  }
  return false;
}
