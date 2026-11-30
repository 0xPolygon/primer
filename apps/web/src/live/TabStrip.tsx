import { useEffect, useRef, useState } from 'react';
import type * as Y from '@y/y';
import { addTab, deleteTab, MAIN_TAB, MAX_TABS, readTabs, renameTab, tabsArray, type Tab } from '@primer/blocks';

/** The document's tabs, kept current as anyone adds, renames or deletes one. */
export function useTabs(doc: Y.Doc): Tab[] {
  const [tabs, setTabs] = useState(() => readTabs(doc));
  useEffect(() => {
    const array = tabsArray(doc);
    const update = () => setTabs(readTabs(doc));
    update();
    array.observe(update);
    return () => array.unobserve(update);
  }, [doc]);
  return tabs;
}

const labelOf = (tab: Tab) => tab.title || (tab.id === MAIN_TAB ? 'Main' : 'Untitled');

/**
 * The tab strip of a live document. Editors add a tab with +, rename it
 * (double-click, or F2 on a focused tab) and delete the open one with x; the
 * first tab is the document itself and stays. It shows once there is more
 * than one tab, or to editors who can add one.
 */
export function TabStrip(props: { doc: Y.Doc; tabs: Tab[]; active: string; onSelect: (id: string) => void; canWrite: boolean }) {
  const { doc, tabs, active, onSelect, canWrite } = props;
  const [renaming, setRenaming] = useState<string | null>(null);
  // Escape cancels a rename; the input's blur on unmount must not save it.
  const cancelled = useRef(false);
  if (!canWrite && tabs.length < 2) return null;

  // Arrow keys move between tabs, as in any tab list.
  const moveFocus = (from: string, step: number) => {
    const i = tabs.findIndex((t) => t.id === from);
    const next = tabs[(i + step + tabs.length) % tabs.length];
    if (!next) return;
    onSelect(next.id);
    document.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(next.id)}"]`)?.focus();
  };

  return (
    <div role="tablist" aria-label="Document tabs" className="flex items-center gap-1 overflow-x-auto border-b border-neutral-200 px-3 dark:border-neutral-800 sm:px-4">
      {tabs.map((tab) =>
        renaming === tab.id ? (
          <input
            key={tab.id}
            autoFocus
            aria-label="Tab title"
            defaultValue={tab.title}
            maxLength={200}
            className="my-1 h-7 w-40 rounded border border-neutral-400 bg-transparent px-2 text-xs text-neutral-900 dark:border-neutral-600 dark:text-neutral-100"
            onBlur={(e) => {
              if (!cancelled.current) renameTab(doc, tab.id, e.currentTarget.value.trim());
              cancelled.current = false;
              setRenaming(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                cancelled.current = true;
                e.currentTarget.blur();
              }
            }}
          />
        ) : (
          <div key={tab.id} className="flex items-center">
            <button
              type="button"
              role="tab"
              aria-selected={tab.id === active}
              tabIndex={tab.id === active ? 0 : -1}
              title={canWrite ? 'Double-click or press F2 to rename' : undefined}
              data-tab-id={tab.id}
              onClick={() => onSelect(tab.id)}
              onDoubleClick={() => canWrite && setRenaming(tab.id)}
              onKeyDown={(e) => {
                if (e.key === 'F2' && canWrite) {
                  e.preventDefault();
                  setRenaming(tab.id);
                }
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  moveFocus(tab.id, e.key === 'ArrowRight' ? 1 : -1);
                }
              }}
              className={`h-8 border-b-2 px-3 text-xs ${
                tab.id === active
                  ? 'border-neutral-900 font-medium text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
                  : 'border-transparent text-neutral-700 hover:text-neutral-900 dark:text-neutral-300 dark:hover:text-neutral-100'
              }`}
            >
              {labelOf(tab)}
            </button>
            {canWrite && tab.id !== MAIN_TAB && tab.id === active && (
              <button
                type="button"
                aria-label={`Delete tab ${labelOf(tab)}`}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-sm text-neutral-700 hover:bg-neutral-100 hover:text-red-700 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-red-400"
                onClick={() => {
                  if (!window.confirm(`Delete the tab "${labelOf(tab)}" and everything on it?`)) return;
                  deleteTab(doc, tab.id);
                  onSelect(MAIN_TAB);
                }}
              >
                ×
              </button>
            )}
          </div>
        ),
      )}
      {canWrite && tabs.length < MAX_TABS && (
        <button
          type="button"
          aria-label="Add tab"
          className="h-8 px-2 text-sm text-neutral-700 hover:text-neutral-900 dark:text-neutral-300 dark:hover:text-neutral-100"
          onClick={() => {
            const tab = addTab(doc, '');
            if (!tab) return;
            onSelect(tab.id);
            setRenaming(tab.id);
          }}
        >
          +
        </button>
      )}
    </div>
  );
}
