import { useEffect, useState } from 'react';
import type { useCreateBlockNote } from '@blocknote/react';
import { SuggestionsExtension } from '@blocknote/core/y';

type Editor = ReturnType<typeof useCreateBlockNote>;

/** The suggestion under the cursor, as BlockNote locates it. */
type Located = { from: number; to: number } | null;

const SUGGESTION_MARKS = ['y-attributed-insert', 'y-attributed-delete', 'y-attributed-format'];

/**
 * Review controls, shown while reviewing. They are BlockNote's own commands
 * (accept and reject one suggestion, or all of them): accepting applies the
 * suggestion to the document from this editor, so it is the accepter's edit.
 * Only people who may edit the document are offered them; everyone else sees
 * the marked-up text and who suggested it.
 */
export function SuggestionBar({
  editor,
  canAccept,
  elsewhere,
}: {
  editor: Editor;
  canAccept: boolean;
  /** Whether the suggestion branch differs from the document outside the text this editor shows. */
  elsewhere: () => boolean;
}) {
  const [at, setAt] = useState<Located>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const locate = () => {
      // The renderer marks suggestions y-attributed-*; BlockNote 0.57's
      // getSuggestionAtSelection looks for other mark names, so look here.
      const ext = editor.getExtension(SuggestionsExtension);
      const { empty, anchor } = editor.prosemirrorState.selection;
      const found = !ext || !empty ? undefined : SUGGESTION_MARKS.map((name) => ext.getMarkAtPos(anchor, name)).find(Boolean);
      setAt(found ? { from: found.range.from, to: found.range.to } : null);
      setNotice(null);
    };
    locate();
    // Deciding on a suggestion changes the text, not the selection: look again then too.
    const offSelection = editor.onSelectionChange(locate);
    const offChange = editor.onChange(locate);
    return () => {
      offSelection();
      offChange();
    };
  }, [editor]);

  const suggestions = editor.getExtension(SuggestionsExtension);
  if (!suggestions) return null;

  // Accepting all applies the whole suggestion branch, which anyone who can
  // read writes to: only while every suggestion is in the text shown here, so
  // nothing the editor can't see (another tab, the tab list, widget labels)
  // reaches the document that way.
  const accept = () => {
    if (at) return suggestions.applySuggestion(at.from, at.to);
    if (elsewhere()) return setNotice('Some suggestions are outside this tab’s text. Accept them one at a time where they are.');
    suggestions.applyAllSuggestions();
  };
  const reject = () => (at ? suggestions.revertSuggestion(at.from, at.to) : suggestions.revertAllSuggestions());

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 bg-neutral-50 px-3 py-1.5 text-xs text-neutral-800 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200 sm:px-4"
      data-suggestion-bar
    >
      <span role={notice ? 'alert' : undefined}>
        {notice ?? (canAccept ? (at ? 'This suggestion' : 'Select a suggestion, or decide on all of them') : 'Suggestions are marked in the text. An editor decides on them.')}
      </span>
      {canAccept && (
        <div className="flex items-center gap-2">
          <button
            // One suggestion or all of them are different controls: a click
            // that starts on one never lands on the other.
            key={at ? 'reject-one' : 'reject-all'}
            type="button"
            onClick={reject}
            className="h-7 rounded border border-neutral-400 px-3 font-medium text-neutral-800 hover:bg-neutral-100 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {at ? 'Reject' : 'Reject all'}
          </button>
          <button
            key={at ? 'accept-one' : 'accept-all'}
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
