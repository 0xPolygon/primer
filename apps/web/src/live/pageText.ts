import * as Y from '@y/y';

// A live HTML page's text in the browser: the same model the server uses
// (apps/api/src/page/pageText.ts). The y/hub document's map
// `doc.get('pageText')` holds one text node per pid; a pid with no entry
// shows its stamped text. Everything written goes in as the single splice
// between the old and new text, so two people typing in one paragraph merge
// character by character.

export const PAGE_TEXT = 'pageText';

/** Longest text one element may hold; the server ignores longer values (apps/api/src/page/pageText.ts MAX_PID_TEXT). */
export const MAX_PID_TEXT = 100_000;

/** A pid's text node, or null when it has none yet or holds more than text
 *  (only a misbehaving socket writer could put that there). */
export function textNode(doc: Y.Doc, pid: string): Y.Node | null {
  const node = doc.get(PAGE_TEXT).getAttr(pid) as unknown;
  if (!(node instanceof Y.Node)) return null;
  const text = nodeText(node);
  return text.length === node.length ? node : null;
}

function nodeText(node: Y.Node): string {
  let text = '';
  for (const child of node.toDelta().children as Iterable<{ insert?: unknown }>) {
    if (typeof child.insert === 'string') text += child.insert;
  }
  return text;
}

/** A pid's current text: its node's, else the stamped `base`. */
export function readText(doc: Y.Doc, pid: string, base: string): string {
  const node = textNode(doc, pid);
  return node ? nodeText(node) : base;
}

/** Sets a pid's text, writing only the changed middle. */
export function writeText(doc: Y.Doc, pid: string, text: string, base: string): void {
  doc.transact(() => {
    const node = textNode(doc, pid);
    if (!node) {
      if (text === base && doc.get(PAGE_TEXT).getAttr(pid) === undefined) return;
      const fresh = new Y.Node();
      doc.get(PAGE_TEXT).setAttr(pid, fresh);
      if (text) fresh.insert(0, text);
      return;
    }
    const { at, remove, insert } = textChange(nodeText(node), text);
    if (remove > 0) node.delete(at, remove);
    if (insert) node.insert(at, insert);
  });
}

/** The single splice that turns `from` into `to`: common prefix and suffix kept. */
export function textChange(from: string, to: string): { at: number; remove: number; insert: string } {
  let prefix = 0;
  const max = Math.min(from.length, to.length);
  while (prefix < max && from[prefix] === to[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix++;
  if (prefix > 0 && isHigh(to.charCodeAt(prefix - 1))) prefix--;
  if (suffix > 0 && isLow(to.charCodeAt(to.length - suffix))) suffix--;
  return { at: prefix, remove: from.length - prefix - suffix, insert: to.slice(prefix, to.length - suffix) };
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Whitespace-normalised text, the server's rule (apps/api/src/page/stamp.ts
 *  pageText): each line's whitespace runs are one space, its ends trimmed. */
export function normalizePageText(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f]+/g, ' ').trim())
    .join('\n');
}

/**
 * The pids people may edit: stamped pids the bridge reported with their
 * stamped text. Pids a script redrew or cloned, and pids missing from the
 * page, stay as the page shows them.
 */
export function editablePids(stamped: Record<string, string>, reported: { pid: string; text: string }[]): Set<string> {
  const editable = new Set<string>();
  const seen = new Set<string>();
  for (const { pid, text } of reported) {
    if (seen.has(pid)) {
      editable.delete(pid);
      continue;
    }
    seen.add(pid);
    const source = stamped[pid];
    if (source !== undefined && normalizePageText(text) === normalizePageText(source)) editable.add(pid);
  }
  return editable;
}
