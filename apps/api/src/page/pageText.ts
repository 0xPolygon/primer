import * as Y from '@y/y';

// A live page's text in its y/hub document: the map `doc.get('pageText')`
// (Yjs 14's map form: attributes) holds one text node per pid. A pid with no
// entry still shows its stamped text. The browser's overlay
// (apps/web/src/live/pageText.ts) and agents write the same way: only the
// changed middle of the text, so concurrent typing in one paragraph merges
// character by character and comment ranges on the rest stay put.

export const PAGE_TEXT = 'pageText';

/** Longest text one pid may hold; longer values are ignored on read. */
export const MAX_PID_TEXT = 100_000;

/** A text node's characters (anything that is not text is ignored). */
export function nodeText(node: unknown): string | null {
  if (!(node instanceof Y.Node)) return null;
  let text = '';
  for (const child of node.toDelta().children as Iterable<{ insert?: unknown }>) {
    if (typeof child.insert === 'string') text += child.insert;
  }
  return text;
}

/**
 * The current text of every pid people or agents have written. Values that
 * are not text nodes, or are over the length cap, are left out: the socket
 * lets editors write anything under any key, and readers of this map treat
 * it as untrusted.
 */
export function readPageTexts(ydoc: Y.Doc): Map<string, string> {
  const out = new Map<string, string>();
  ydoc.get(PAGE_TEXT).forEachAttr((value: unknown, pid: string | number) => {
    const text = nodeText(value);
    if (text !== null && text.length <= MAX_PID_TEXT) out.set(String(pid), text);
  });
  return out;
}

/**
 * Sets `pid`'s text to `text`. A pid with no entry yet reads as `base` (its
 * stamped text; null always creates the entry). Only the changed middle
 * (between the common prefix and suffix) is replaced. Returns whether
 * anything changed.
 */
export function writePageText(ydoc: Y.Doc, pid: string, text: string, base: string | null): boolean {
  const map = ydoc.get(PAGE_TEXT);
  const node = map.getAttr(pid) as unknown;
  const current = nodeText(node);
  // No entry yet, or one holding more than text (only a socket writer could
  // put that there): start a fresh text node.
  if (current === null || current.length !== (node as Y.Node).length) {
    if (text === base) return false;
    const fresh = new Y.Node();
    map.setAttr(pid, fresh);
    if (text) fresh.insert(0, text);
    return true;
  }
  const { at, remove, insert } = textChange(current, text);
  if (remove === 0 && insert === '') return false;
  ydoc.transact(() => {
    if (remove > 0) (node as Y.Node).delete(at, remove);
    if (insert) (node as Y.Node).insert(at, insert);
  });
  return true;
}

/** The single splice that turns `from` into `to`: common prefix and suffix kept. */
export function textChange(from: string, to: string): { at: number; remove: number; insert: string } {
  let prefix = 0;
  const max = Math.min(from.length, to.length);
  while (prefix < max && from[prefix] === to[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix++;
  // Never split a surrogate pair.
  if (prefix > 0 && isHighSurrogate(to.charCodeAt(prefix - 1))) prefix--;
  if (suffix > 0 && isLowSurrogate(to.charCodeAt(to.length - suffix))) suffix--;
  return { at: prefix, remove: from.length - prefix - suffix, insert: to.slice(prefix, to.length - suffix) };
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
