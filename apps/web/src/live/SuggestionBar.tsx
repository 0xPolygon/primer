import { useEffect, useState } from 'react';
import type { useCreateBlockNote } from '@blocknote/react';
import { SuggestionsExtension } from '@blocknote/core/y';
import type { Node as PmNode } from '@tiptap/pm/model';

type Editor = ReturnType<typeof useCreateBlockNote>;

/** The suggestion under the cursor, as BlockNote locates it. */
type Located = { from: number; to: number } | null;

/**
 * Review controls, shown while reviewing. They are BlockNote's own commands
 * (accept and reject one suggestion, or all of them): accepting applies the
 * suggestion to the document from this editor, so it is the accepter's edit.
 * Only people who may edit the document are offered them; everyone else sees
 * the marked-up text and who suggested it.
 */
export function SuggestionBar({ editor, canAccept }: { editor: Editor; canAccept: boolean }) {
  const [at, setAt] = useState<Located>(null);

  useEffect(() => {
    const locate = () => {
      const found = editor.getExtension(SuggestionsExtension)?.getSuggestionAtSelection();
      setAt(found ? { from: found.range.from, to: found.range.to } : null);
    };
    locate();
    return editor.onSelectionChange(locate);
  }, [editor]);

  const suggestions = editor.getExtension(SuggestionsExtension);
  if (!suggestions) return null;

  // Accepting all takes every suggestion in the text this editor shows (the
  // open tab), one by one, never the whole suggestion branch at once: anyone
  // who can read writes there, so its other parts (other tabs, the tab list,
  // page and widget text) are never applied to the document. Rejecting all
  // only clears the branch, which never changes the document.
  const each = (decide: (from: number, to: number) => void) => {
    // Last first, re-reading the text after each decision (it moves what follows).
    for (let guard = 0; guard < 1000; guard++) {
      const last = suggestionRanges(editor).pop();
      if (!last) return;
      const before = editor.prosemirrorState.doc;
      decide(last.from, last.to);
      if (editor.prosemirrorState.doc.eq(before)) return;
    }
  };
  const accept = () => (at ? suggestions.applySuggestion(at.from, at.to) : each(suggestions.applySuggestion));
  const reject = () => (at ? suggestions.revertSuggestion(at.from, at.to) : suggestions.revertAllSuggestions());

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 bg-neutral-50 px-3 py-1.5 text-xs text-neutral-800 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200 sm:px-4"
      data-suggestion-bar
    >
      <span>{canAccept ? (at ? 'This suggestion' : 'Select a suggestion, or decide on all of them') : 'Suggestions are marked in the text. An editor decides on them.'}</span>
      {canAccept && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={reject}
            className="h-7 rounded border border-neutral-400 px-3 font-medium text-neutral-800 hover:bg-neutral-100 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {at ? 'Reject' : 'Reject all'}
          </button>
          <button
            type="button"
            onClick={accept}
            className="h-7 rounded bg-neutral-900 px-3 font-medium text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            {at ? 'Accept' : 'Accept all'}
          </button>
        </div>
      )}
    </div>
  );
}

const SUGGESTION_MARKS = new Set(['y-attributed-insert', 'y-attributed-delete', 'y-attributed-format']);

/** The suggested runs of the editor's text, in order. */
function suggestionRanges(editor: Editor): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  editor.prosemirrorState.doc.descendants((node: PmNode, pos: number) => {
    if (!node.isText || !node.marks.some((m) => SUGGESTION_MARKS.has(m.type.name))) return;
    ranges.push({ from: pos, to: pos + node.nodeSize });
  });
  return ranges;
}
