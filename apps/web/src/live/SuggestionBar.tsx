import { useEffect, useState } from 'react';
import type { useCreateBlockNote } from '@blocknote/react';
import { SuggestionsExtension } from '@blocknote/core/y';

type Editor = ReturnType<typeof useCreateBlockNote>;

/** One suggestion in the text, as BlockNote locates it. */
type Located = { from: number; to: number; text: string };

const SUGGESTION_MARKS = ['y-attributed-insert', 'y-attributed-delete', 'y-attributed-format'];

type PmNode = { isText: boolean; nodeSize: number; textContent: string; marks: readonly { type: { name: string } }[] };

/**
 * Every suggestion in the text shown, in document order. A suggested block
 * (a new paragraph, say) carries the mark on the block itself: it is one
 * suggestion, its whole range, with the text inside it.
 */
function suggestionsIn(editor: Editor): Located[] {
  const ext = editor.getExtension(SuggestionsExtension);
  if (!ext) return [];
  const out: Located[] = [];
  editor.prosemirrorState.doc.descendants((node: PmNode, pos: number) => {
    const mark = node.marks.find((m) => SUGGESTION_MARKS.includes(m.type.name));
    if (!mark) return true;
    if (!node.isText) {
      out.push({ from: pos, to: pos + node.nodeSize, text: node.textContent });
      return false;
    }
    const found = ext.getMarkAtPos(pos + 1, mark.type.name) ?? ext.getMarkAtPos(pos, mark.type.name);
    if (found && !out.some((s) => s.from === found.range.from && s.to === found.range.to)) {
      out.push({ from: found.range.from, to: found.range.to, text: found.text });
    }
    return true;
  });
  return out.sort((a, b) => a.from - b.from);
}

const quote = (text: string) => `“${text.length > 40 ? `${text.slice(0, 40)}…` : text}”`;

/**
 * Review controls, shown while reviewing. They are BlockNote's own commands
 * (accept and reject one suggestion, or all of them): accepting applies the
 * suggestion to the document from this editor, so it is the accepter's edit.
 * Only people who may edit the document are offered them; everyone else sees
 * the marked-up text and who suggested it.
 *
 * Reviewing is read-only, so there is no caret: a suggestion is picked by
 * clicking it, or with Previous and Next from the keyboard.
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
  const [all, setAll] = useState<Located[]>([]);
  const [at, setAt] = useState<Located | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const ext = editor.getExtension(SuggestionsExtension);
    const recount = () => {
      const found = suggestionsIn(editor);
      setAll(found);
      // Deciding on a suggestion (here or elsewhere) changes the text: keep the pick only while it is still one.
      setAt((prev) => (prev ? (found.find((s) => s.from === prev.from) ?? null) : null));
    };
    recount();
    const onClick = (e: MouseEvent) => {
      if (!editor.domElement?.contains(e.target as Node)) return;
      const found = ext?.getSuggestionAtCoords({ left: e.clientX, top: e.clientY });
      // Text inside a suggested block is that block's suggestion.
      setAt((found && suggestionsIn(editor).find((s) => s.from <= found.range.from && found.range.to <= s.to)) || null);
      setNotice(null);
    };
    document.addEventListener('click', onClick);
    const offChange = editor.onChange(recount);
    return () => {
      document.removeEventListener('click', onClick);
      offChange();
    };
  }, [editor]);

  // The picked suggestion is outlined and kept in view.
  useEffect(() => {
    if (!at) return;
    const el = editor.getExtension(SuggestionsExtension)?.getSuggestionElementAtPos(at.from);
    if (!el) return;
    el.setAttribute('data-picked', '');
    el.scrollIntoView({ block: 'nearest' });
    return () => el.removeAttribute('data-picked');
  }, [editor, at]);

  const suggestions = editor.getExtension(SuggestionsExtension);
  if (!suggestions) return null;

  const step = (by: 1 | -1) => {
    if (all.length === 0) return;
    const index = at ? all.findIndex((s) => s.from === at.from) : -1;
    const next = index === -1 ? (by === 1 ? 0 : all.length - 1) : (index + by + all.length) % all.length;
    setAt(all[next]!);
    setNotice(null);
  };

  // Accepting all applies the whole suggestion branch, which anyone who can
  // read writes to: only while every suggestion is in the text shown here, so
  // nothing the editor can't see (another tab, the tab list, widget labels)
  // reaches the document that way.
  const accept = () => {
    if (at) {
      suggestions.applySuggestion(at.from, at.to);
      return setAt(null);
    }
    if (elsewhere()) return setNotice('Some suggestions are outside this tab’s text. Accept them one at a time where they are.');
    if (window.confirm('Accept every suggestion in this document?')) suggestions.applyAllSuggestions();
  };
  const reject = () => {
    if (at) {
      suggestions.revertSuggestion(at.from, at.to);
      return setAt(null);
    }
    if (window.confirm('Reject every suggestion in this document? They are removed for everyone.')) suggestions.revertAllSuggestions();
  };

  // Suggestions outside this tab's text keep the bar from saying there are none.
  const none = all.length === 0 && !elsewhere();
  const message =
    notice ??
    (none
      ? 'No suggestions to review.'
      : !canAccept
        ? 'Suggestions are marked in the text. An editor decides on them.'
        : at
          ? `Accept or reject ${quote(at.text)}.`
          : 'Click a suggestion, or use Next, to decide on it. Or decide on all of them.');

  const quiet =
    'min-h-11 rounded border border-neutral-400 px-3 font-medium text-neutral-800 hover:bg-neutral-100 sm:min-h-7 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800';
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 bg-neutral-50 px-3 py-1.5 text-xs text-neutral-800 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200 sm:px-4"
      data-suggestion-bar
    >
      <span role={notice ? 'alert' : 'status'}>{message}</span>
      {canAccept && !none && (
        <div className="flex flex-wrap items-center gap-2">
          {all.length > 0 && (
            <>
              <button type="button" onClick={() => step(-1)} className={quiet} aria-label="Previous suggestion">
                Previous
              </button>
              <button type="button" onClick={() => step(1)} className={quiet} aria-label="Next suggestion">
                Next
              </button>
            </>
          )}
          <button
            // One suggestion or all of them are different controls: a click
            // that starts on one never lands on the other.
            key={at ? 'reject-one' : 'reject-all'}
            type="button"
            onClick={reject}
            className={quiet}
          >
            {at ? 'Reject' : 'Reject all'}
          </button>
          <button
            key={at ? 'accept-one' : 'accept-all'}
            type="button"
            onClick={accept}
            className="min-h-11 rounded bg-neutral-900 px-3 font-medium text-white hover:bg-neutral-800 sm:min-h-7 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            {at ? 'Accept' : 'Accept all'}
          </button>
        </div>
      )}
    </div>
  );
}
