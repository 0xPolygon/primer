import type * as Y from '@y/y';

/** A document's tab: an entry of the Y.Doc's `tabs` array. Each tab's blocks live in their own fragment. */
export type Tab = { id: string; title: string };

/** The first tab: the document itself, in the fragment BlockNote binds by default. */
export const MAIN_TAB = 'main';
export const MAX_TABS = 50;
const MAX_TITLE = 200;
const TAB_ID = /^[\w-]{1,64}$/;

/** Whether `id` can name a tab (it becomes part of a fragment name). */
export function isTabId(id: unknown): id is string {
  return typeof id === 'string' && TAB_ID.test(id);
}

/** The XML fragment a tab's blocks live in: `prosemirror` for the main tab, `prosemirror:<tabId>` for the rest. */
export function tabFragmentName(tabId: string): string {
  return tabId === MAIN_TAB ? 'prosemirror' : `prosemirror:${tabId}`;
}

type TabArray = {
  toArray(): unknown[];
  get(index: number): unknown;
  length: number;
  push(items: Tab[]): void;
  insert(index: number, items: Tab[]): void;
  delete(index: number, length?: number): void;
  observe(f: () => void): unknown;
  unobserve(f: () => void): void;
};

/** The shared array: the order and titles of the tabs after `main`. */
export function tabsArray(doc: Y.Doc): TabArray {
  return doc.get('tabs') as unknown as TabArray;
}

/**
 * The tabs in order, `main` first. A document nobody has added a tab to has
 * only `main`. Entries a client wrote that aren't tabs are skipped: the
 * document is client-writable.
 */
export function readTabs(doc: Y.Doc): Tab[] {
  const tabs: Tab[] = [{ id: MAIN_TAB, title: '' }];
  const seen = new Set([MAIN_TAB]);
  for (const entry of tabsArray(doc).toArray()) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, title } = entry as Record<string, unknown>;
    if (!isTabId(id) || typeof title !== 'string') continue;
    if (id === MAIN_TAB) tabs[0] = { id, title: title.slice(0, MAX_TITLE) };
    else if (!seen.has(id) && tabs.length < MAX_TABS) {
      seen.add(id);
      tabs.push({ id, title: title.slice(0, MAX_TITLE) });
    }
  }
  return tabs;
}

// Each change touches only its own entry of the shared array, so concurrent
// adds, renames and deletes by different people merge instead of one person's
// whole-list rewrite resurrecting or duplicating the other's tabs.

const idOf = (entry: unknown): unknown => (typeof entry === 'object' && entry !== null ? (entry as { id?: unknown }).id : undefined);

/** Adds a tab at the end (`id` defaults to a new UUID). Returns null when the document is at the tab limit. */
export function addTab(doc: Y.Doc, title: string, id: string = crypto.randomUUID()): Tab | null {
  if (readTabs(doc).length >= MAX_TABS || !isTabId(id) || readTabs(doc).some((t) => t.id === id)) return null;
  const tab = { id, title: title.slice(0, MAX_TITLE) };
  tabsArray(doc).push([tab]);
  return tab;
}

export function renameTab(doc: Y.Doc, id: string, title: string): void {
  const array = tabsArray(doc);
  const next = { id, title: title.slice(0, MAX_TITLE) };
  doc.transact(() => {
    const at = array.toArray().findIndex((entry) => idOf(entry) === id);
    if (at === -1) {
      // `main` has no entry until it is first renamed.
      if (id === MAIN_TAB) array.push([next]);
      return;
    }
    array.delete(at, 1);
    array.insert(at, [next]);
  });
}

/**
 * Deletes a tab (never `main`) and its blocks, so a deleted tab stops
 * counting toward the document's size.
 */
export function deleteTab(doc: Y.Doc, id: string): void {
  if (id === MAIN_TAB) return;
  const array = tabsArray(doc);
  const fragment = doc.get(tabFragmentName(id)) as unknown as { length: number; delete(index: number, length: number): void };
  doc.transact(() => {
    for (let i = array.length - 1; i >= 0; i--) if (idOf(array.get(i)) === id) array.delete(i, 1);
    if (fragment.length > 0) fragment.delete(0, fragment.length);
  });
}
