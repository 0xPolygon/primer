// Page text stamping for live HTML pages (ported from #162's page/stamp.ts).
//
// An HTML page's editable text lives in elements whose children are only text
// and <br>. At creation each such element gets a stable `data-pid`, inserted
// into the upload so the rest of the page stays byte for byte. People and
// agents edit a pid's text in the live document (`pageText`, see
// pageText.ts); it is spliced back at the element's source span on demand
// (splice.ts).
//
// Interactive elements are never page text, and neither is anything inside
// them: a reader must never be able to change what a button or link says,
// and the page's own controls keep working as authored.
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { spliceSpans } from './splice.ts';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
type TextNode = DefaultTreeAdapterMap['textNode'];

export type PidInfo = {
  pid: string;
  tag: string;
  /** The element's content in the source: `[startTag.endOffset, endTag.startOffset]`. */
  span: [number, number];
  /** The text people edit: see `pageText`. */
  text: string;
  /** Inside <svg>, where a line break can't be markup (`<br>` would end the SVG). */
  svg: boolean;
};

/** Elements whose content is never page text: not text at all. */
const NOT_TEXT = ['script', 'style', 'template', 'title', 'head', 'noscript', 'iframe', 'object'];
/** Interactive elements: never page text, nor anything inside them. */
export const INTERACTIVE_TAGS = ['a', 'button', 'label', 'select', 'option', 'summary', 'input', 'textarea'];
const SKIP_TAGS = new Set([...NOT_TEXT, ...INTERACTIVE_TAGS]);

export const VALID_PID = /^[A-Za-z0-9_-]{1,64}$/;

/** Most text elements a live page may have (the browser bridge reports them in one message: companion/protocol.ts). */
export const MAX_PAGE_PIDS = 20_000;

/** Deepest element nesting a page may have; past it the page is refused (the walk recurses). */
export const MAX_NESTING = 512;

export class PageTooDeep extends Error {
  constructor() {
    super(`The page nests elements more than ${MAX_NESTING} levels deep.`);
  }
}

/**
 * Whether an element (and everything inside it) is out of bounds for page
 * text: a non-text or interactive tag, `role="button"`, `contenteditable`, or
 * any inline event handler (`on*` attribute).
 */
export function isSkipped(el: Element): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  for (const a of el.attrs) {
    const name = a.name.toLowerCase();
    if (name.startsWith('on')) return true;
    if (name === 'contenteditable') return true;
    if (name === 'role' && a.value.trim().toLowerCase() === 'button') return true;
  }
  return false;
}

/**
 * The one text form for page text, used for the stamped text, splicing and
 * the bridge's script-drawn check: `<br>` is `\n`; outside <pre>, every other
 * run of ASCII whitespace is one space and the ends are trimmed (so source
 * indentation never reads as an edit); inside <pre> the text is kept as is.
 */
export function pageText(parts: (string | '\n')[], pre: boolean): string {
  if (pre) return parts.join('');
  return parts
    .map((p) => (p === '\n' ? '\n' : p.replace(/[ \t\n\r\f]+/g, ' ')))
    .join('')
    .split('\n')
    .map((line) => line.trim())
    .join('\n');
}

type Candidate = Omit<PidInfo, 'pid'> & { el: Element; keptPid?: string };

const hasPidAttr = (el: Element) => el.attrs.some((a) => a.name === 'data-pid');

/**
 * Every text candidate of a page in document order, and every element that
 * carries a `data-pid` without being one (strays: inside a skipped subtree,
 * or holding more than text).
 */
function scan(html: string): { elements: Candidate[]; strays: Element[] } {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const elements: Candidate[] = [];
  const strays: Element[] = [];

  const strayAll = (el: Element, depth: number): void => {
    if (depth > MAX_NESTING) throw new PageTooDeep();
    if (hasPidAttr(el)) strays.push(el);
    for (const child of childElements(el)) strayAll(child, depth + 1);
  };

  const visit = (el: Element, pre: boolean, depth: number): void => {
    if (depth > MAX_NESTING) throw new PageTooDeep();
    if (isSkipped(el)) {
      // A pid anywhere in here would let the bridge write into it.
      strayAll(el, depth);
      return;
    }
    const inPre = pre || el.tagName === 'pre';
    const parts = textParts(el);
    const loc = el.sourceCodeLocation;
    if (parts && loc?.startTag && loc.endTag) {
      const text = pageText(parts, inPre);
      if (text.trim().length > 0) {
        const existing = el.attrs.find((a) => a.name === 'data-pid')?.value;
        elements.push({
          el,
          tag: el.tagName,
          span: [loc.startTag.endOffset, loc.endTag.startOffset],
          text,
          svg: el.namespaceURI === 'http://www.w3.org/2000/svg',
          ...(existing !== undefined && VALID_PID.test(existing) ? { keptPid: existing } : {}),
        });
        return;
      }
    }
    if (hasPidAttr(el)) strays.push(el);
    for (const child of childElements(el)) visit(child, inPre, depth + 1);
  };

  const htmlEl = doc.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'html');
  const body = htmlEl?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'body');
  if (htmlEl) {
    if (hasPidAttr(htmlEl)) strays.push(htmlEl);
    // Nothing outside <body> is page text.
    for (const child of childElements(htmlEl)) if (child !== body) strayAll(child, 1);
  }
  if (body) {
    if (hasPidAttr(body)) strays.push(body);
    for (const child of childElements(body)) visit(child, false, 1);
  }
  return { elements, strays };
}

function childElements(el: Element): Element[] {
  const kids = (el.tagName === 'template' ? ((el as unknown as { content: Element }).content?.childNodes ?? []) : el.childNodes) as Node[];
  return kids.filter((n): n is Element => 'tagName' in n);
}

/** The element's children as text and `\n` (for <br>), or null when it holds anything else. */
function textParts(el: Element): (string | '\n')[] | null {
  if (el.childNodes.length === 0) return null;
  const parts: (string | '\n')[] = [];
  for (const child of el.childNodes as Node[]) {
    if (child.nodeName === '#text') parts.push((child as TextNode).value);
    else if (child.nodeName === '#comment') continue;
    else if ('tagName' in child && child.tagName === 'br' && child.childNodes.length === 0) parts.push('\n');
    else return null;
  }
  return parts;
}

/**
 * The pids of a stamped page: its text elements that carry a valid pid,
 * first occurrence only. Elements outside the rules (inside an interactive
 * element, say) never count, whatever attributes they carry.
 */
export function readPids(stamped: string): PidInfo[] {
  const seen = new Set<string>();
  const out: PidInfo[] = [];
  for (const { keptPid, tag, span, text, svg } of scan(stamped).elements) {
    if (keptPid === undefined || seen.has(keptPid)) continue;
    seen.add(keptPid);
    out.push({ pid: keptPid, tag, span, text, svg });
  }
  return out;
}

/**
 * A new upload of an existing page: its previous base's pids, and every pid
 * that ever held text in its live document (`reserved`), so a new element
 * never inherits a gone element's text.
 */
export type PidCarry = { previous: PidInfo[]; reserved: Iterable<string> };

/**
 * Stamps every text element of `original` with a `data-pid`. A valid, unique
 * existing `data-pid` is kept (on a new upload of a page, only one its
 * previous base had). With `carry`, an element with the same tag and text as
 * one of the previous base's takes that element's pid, in page order. Every
 * other text element gets a fresh `p<n>` that no element of the page, and no
 * reserved pid, already uses. Inserting ` data-pid="…"` into start tags is
 * the only change, except that a duplicate or invalid `data-pid` is
 * rewritten in place and one on an element that is not page text is removed
 * (the bridge writes text into every element carrying a pid, so a stray one
 * would wipe its children).
 */
export function stampPage(original: string, carry?: PidCarry): { stamped: string; pids: PidInfo[] } {
  const { elements, strays } = scan(original);

  const known = carry ? new Set(carry.previous.map((p) => p.pid)) : null;
  const seen = new Set<string>();
  for (const e of elements) {
    if (e.keptPid === undefined) continue;
    if (seen.has(e.keptPid) || (known !== null && !known.has(e.keptPid))) delete e.keptPid;
    else seen.add(e.keptPid);
  }
  const carried = new Map<Candidate, string>();
  if (carry) {
    const byText = new Map<string, string[]>();
    for (const p of carry.previous) {
      if (seen.has(p.pid)) continue;
      const key = `${p.tag}\u0000${p.text}`;
      byText.set(key, [...(byText.get(key) ?? []), p.pid]);
    }
    for (const e of elements) {
      if (e.keptPid !== undefined) continue;
      const pid = byText.get(`${e.tag}\u0000${e.text}`)?.shift();
      if (pid === undefined) continue;
      carried.set(e, pid);
      seen.add(pid);
    }
    for (const pid of carry.reserved) seen.add(pid);
  }
  let next = 1;
  const fresh = (): string => {
    while (seen.has(`p${next}`)) next++;
    const pid = `p${next++}`;
    seen.add(pid);
    return pid;
  };

  // Edits as [offset, deleteLength, insert], applied in one pass.
  const edits: [number, number, string][] = [];
  for (const e of elements) {
    const loc = e.el.sourceCodeLocation!;
    const attr = loc.attrs?.['data-pid'];
    if (e.keptPid !== undefined) continue;
    const pid = carried.get(e) ?? fresh();
    if (attr) edits.push([attr.startOffset, attr.endOffset - attr.startOffset, `data-pid="${pid}"`]);
    // Before the tag's final `>`; a stray `/` before it is ignored by HTML parsers.
    else edits.push([loc.startTag!.endOffset - 1, 0, ` data-pid="${pid}"`]);
  }
  for (const el of strays) {
    const attr = el.sourceCodeLocation?.attrs?.['data-pid'];
    if (!attr) continue;
    // Remove the attribute and the whitespace before it.
    let start = attr.startOffset;
    while (start > 0 && /\s/.test(original[start - 1]!)) start--;
    edits.push([start, attr.endOffset - start, '']);
  }
  const stamped = spliceSpans(
    original,
    edits.map(([at, len, html]) => ({ span: [at, at + len] as [number, number], html })),
  );
  return { stamped, pids: readPids(stamped) };
}

/** `stampPage` for a create request: the stamped HTML, or why the page can't be live. */
export function stampOrRefuse(html: string, carry?: PidCarry): { ok: true; html: string } | { ok: false; message: string } {
  try {
    const { stamped, pids } = stampPage(html, carry);
    if (pids.length > MAX_PAGE_PIDS) {
      return { ok: false, message: `The page has ${pids.length} text elements; a live page holds at most ${MAX_PAGE_PIDS}. Upload it as immutable.` };
    }
    return { ok: true, html: stamped };
  } catch (err) {
    if (err instanceof PageTooDeep) return { ok: false, message: `${err.message} Upload it as immutable.` };
    throw err;
  }
}
