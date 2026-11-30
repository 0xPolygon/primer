// Carries open comment threads onto a newly published version.
//
// A thread belongs to its document. When a version is published, every open
// thread gets a placement on it. The thread is placed where its quoted text
// occurs with the same text right before it or right after it (CONTEXT_CHARS
// characters) as on the version it was started on, if that is exactly one
// place. Otherwise the placement has no anchor and the thread shows as
// "context changed". There is no fuzzy matching: a thread is either on the
// exact words it was about or it says that it isn't.
//
// The match runs on the version's <body> text as the companion's text walk sees
// it (every text node in document order, script and style text included) with
// whitespace runs collapsed to one space, so reformatting the HTML doesn't move
// a thread. A browser selection across blocks carries line breaks the DOM text
// doesn't have (`<p>a</p><p>b</p>` is "ab" there, "a\n\nb" in the selection),
// so the text gets a synthetic space at each block boundary that matching may
// use or skip. Anywhere else a space is part of the words: "now here" is not
// "nowhere".
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { AnchorData, TextRangeAnchor } from '@polygonlabs/primer-api-types';
import { isElementPathAnchor, isTextRangeAnchor } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { documents, threadPlacements, threads, versions } from '../db/schema.ts';
import type { Storage } from '../storage/types.ts';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Characters of surrounding text compared on each side of the quote. */
export const CONTEXT_CHARS = 32;

export interface BodyText {
  /** Body text with every whitespace run collapsed to one space, plus a space
   *  at each block boundary that has none. */
  text: string;
  /** For each character of `text`, its offset in the raw (uncollapsed) text. */
  rawOffset: number[];
  /** For each character of `text`, whether it is a block-boundary space that
   *  the DOM text doesn't have. */
  synthetic: boolean[];
  /** For each character of `text`, whether it is a space at a block boundary
   *  (synthetic or real): matching may use it or skip it. */
  boundary: boolean[];
}

const BLOCKS = new Set(
  'address article aside blockquote body br caption dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td tfoot th thead tr ul'.split(
    ' ',
  ),
);

/** The collapsed text of an HTML document's <body>. */
export function bodyText(html: string): BodyText {
  const doc = parse(html);
  const htmlEl = doc.childNodes.find((n) => (n as Element).tagName === 'html') as Element | undefined;
  const body = htmlEl?.childNodes.find((n) => (n as Element).tagName === 'body') as Element | undefined;
  let raw = '';
  const breaks = new Set<number>();
  const walk = (node: Node): void => {
    if (node.nodeName === '#text') {
      raw += (node as DefaultTreeAdapterMap['textNode']).value;
      return;
    }
    // <template> content lives in `content`, which a DOM text walk skips too.
    const block = BLOCKS.has(node.nodeName);
    if (block) breaks.add(raw.length);
    for (const child of (node as Element).childNodes ?? []) walk(child);
    if (block) breaks.add(raw.length);
  };
  if (body) walk(body);

  let text = '';
  const rawOffset: number[] = [];
  const synthetic: boolean[] = [];
  const boundary: boolean[] = [];
  const push = (ch: string, at: number, fake: boolean, edge: boolean): void => {
    text += ch;
    rawOffset.push(at);
    synthetic.push(fake);
    boundary.push(edge);
  };
  for (let i = 0; i < raw.length; i++) {
    const edge = breaks.has(i) && text.length > 0;
    const space = /\s/.test(raw[i]);
    // The boundary's space is the real whitespace there when there is any (the
    // DOM text has it); only a boundary with none gets a synthetic one.
    if (edge && text.endsWith(' ')) boundary[boundary.length - 1] = true;
    else if (edge && !space) push(' ', i, true, true);
    if (space) {
      if (!text.endsWith(' ')) push(' ', i, false, edge);
    } else {
      push(raw[i], i, false, false);
    }
  }
  return { text, rawOffset, synthetic, boundary };
}

/** A context cut at a fixed code-unit count can split a surrogate pair; a lone
 *  surrogate can't be stored (Postgres jsonb rejects it). Drop a dangling half. */
function wholeChars(s: string, side: 'prefix' | 'suffix'): string {
  if (side === 'prefix') return /^[\uDC00-\uDFFF]/.test(s) ? s.slice(1) : s;
  return /[\uD800-\uDBFF]$/.test(s) ? s.slice(0, -1) : s;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ');
}

/** Where `needle` matches `body.text` at `at`, as the end index, or -1.
 *  Synthetic spaces the needle doesn't have are skipped. */
function matchAt(body: BodyText, needle: string, at: number, from = 0): number {
  let i = at;
  for (let j = from; j < needle.length; ) {
    if (i >= body.text.length) return -1;
    if (body.text[i] === needle[j]) {
      i++;
      j++;
    } else if (body.boundary[i]) i++;
    else return -1;
  }
  return i;
}

/** The [start, end) of every place `needle` matches. */
function occurrences(body: BodyText, needle: string): [number, number][] {
  const out: [number, number][] = [];
  if (needle.length === 0) return out;
  for (let i = 0; i < body.text.length; i++) {
    if (body.boundary[i] && needle[0] !== ' ') continue;
    const end = matchAt(body, needle, i);
    if (end !== -1) out.push([i, end]);
  }
  return out;
}

/** The text between two indexes as the DOM has it: without synthetic spaces. */
function domText(body: BodyText, from: number, to: number): string {
  let out = '';
  for (let i = Math.max(0, from); i < to && i < body.text.length; i++) if (!body.synthetic[i]) out += body.text[i];
  return out;
}

/** First index in `list` whose value is >= `value` (list is ascending). */
function lowerBound(list: number[], value: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The quote with its context on the originating version, or null when the
 *  anchor can't be pinned to one place there. */
function quoteInOrigin(
  anchor: TextRangeAnchor,
  origin: BodyText,
): { prefix: string; quote: string; suffix: string; docContext: boolean } | null {
  const quote = collapse(anchor.selectorText).trim();
  if (quote.length === 0) return null;

  // Legacy anchors carry their own context, relative to their block unless they
  // were placed by this code (containerPath 'body'): empty there is not a document edge.
  if (typeof anchor.prefix === 'string' && typeof anchor.suffix === 'string') {
    return {
      prefix: wholeChars(collapse(anchor.prefix).slice(-CONTEXT_CHARS), 'prefix'),
      quote,
      suffix: wholeChars(collapse(anchor.suffix).slice(0, CONTEXT_CHARS), 'suffix'),
      docContext: anchor.containerPath === 'body',
    };
  }

  // Position anchors: the offsets index the live DOM text, which matches the
  // stored HTML unless the document's scripts changed it. Use the offsets when
  // their text is the quote; else the quote's only occurrence; else give up.
  let at: [number, number] | undefined;
  if (typeof anchor.start === 'number' && typeof anchor.end === 'number') {
    let from = lowerBound(origin.rawOffset, anchor.start);
    let to = lowerBound(origin.rawOffset, anchor.end);
    while (from < to && origin.text[from] === ' ') from++;
    while (to > from && origin.text[to - 1] === ' ') to--;
    if (matchAt(origin, quote, from) === to) at = [from, to];
  }
  if (!at) {
    const hits = occurrences(origin, quote);
    if (hits.length !== 1) return null;
    at = hits[0];
  }
  return {
    prefix: wholeChars(origin.text.slice(Math.max(0, at[0] - CONTEXT_CHARS), at[0]), 'prefix'),
    quote,
    suffix: wholeChars(origin.text.slice(at[1], at[1] + CONTEXT_CHARS), 'suffix'),
    docContext: true,
  };
}

/**
 * Places a text-range anchor from its originating version onto a target
 * version. Returns the anchor to store for the target, or null when there
 * isn't exactly one occurrence of the quote with its preceding or following
 * context unchanged ("context changed"). Whitespace runs are equal and block
 * boundaries may or may not show as a space; no other word boundary moves.
 *
 * The returned anchor uses the context shape (`prefix`/`selectorText`/`suffix`
 * with `containerPath: 'body'`) built from the target's own DOM text, which the
 * companion resolves by searching the live text, so it can never highlight
 * different words than the ones matched.
 */
export function placeTextRange(
  anchor: TextRangeAnchor,
  origin: BodyText,
  target: BodyText,
): TextRangeAnchor | null {
  const q = quoteInOrigin(anchor, origin);
  if (!q) return null;
  const found = new Map<number, number>();
  // Empty context means the quote sat at the document's start (or end): that
  // only counts as evidence where the target has the same boundary. A quote
  // with no context on either side is the whole document and stands alone, and
  // block-relative legacy context says nothing about the document's edges.
  const bare = !q.docContext || (q.prefix.trim() === '' && q.suffix.trim() === '');
  const startsDoc = (at: number): boolean => target.text.slice(0, at).trim() === '';
  const endsDoc = (at: number): boolean => target.text.slice(at).trim() === '';
  for (const [from] of occurrences(target, q.prefix + q.quote)) {
    if (!bare && q.prefix.trim() === '' && !startsDoc(from)) continue;
    const start = matchAt(target, q.prefix, from);
    if (start === -1) continue;
    // The block-boundary space between the context and the quote belongs to neither.
    let qs = start;
    while (target.boundary[qs] && q.quote[0] !== ' ') qs++;
    found.set(qs, matchAt(target, q.quote, qs));
  }
  for (const [from] of occurrences(target, q.quote + q.suffix)) {
    const to = matchAt(target, q.quote, from);
    if (!bare && q.suffix.trim() === '' && !endsDoc(to)) continue;
    found.set(from, to);
  }
  if (found.size !== 1) return null;
  const [[from, to]] = found;
  return {
    type: 'text-range',
    selectorText: domText(target, from, to),
    prefix: wholeChars(domText(target, from - CONTEXT_CHARS, from), 'prefix'),
    suffix: wholeChars(domText(target, to, to + CONTEXT_CHARS), 'suffix'),
    containerPath: 'body',
  };
}

/** Takes the lock a publish holds exclusively (the document row), so a thread
 *  state change and a publish run one after the other: the publish then sees
 *  the thread as it was left, and the change sees the version the publish made. */
export async function lockDocumentForThreads(tx: Tx, documentId: string): Promise<void> {
  await tx.execute(sql`SELECT id FROM documents WHERE id = ${documentId} FOR SHARE`);
}

/**
 * Gives a thread that is open again a placement on the document's latest version
 * and returns that version's id (null when the thread or version is missing).
 * Resolved threads and threads without a live comment stay behind at publish,
 * so one that comes back later has no placement there and would be invisible
 * until the next publish. Element anchors carry over unchanged; a text range
 * cannot be matched without the version text, so it shows as "context changed"
 * until the next publish matches it. Call under `lockDocumentForThreads`.
 */
export async function placeReopened(tx: Tx, threadId: string): Promise<string | null> {
  const [t] = await tx
    .select({ documentId: threads.documentId, versionId: threads.versionId, anchor: threads.anchor, mode: documents.mode })
    .from(threads)
    .innerJoin(documents, eq(documents.id, threads.documentId))
    .where(eq(threads.id, threadId));
  if (!t) return null;
  // A live document's threads stay on version 1 (the live text), where they started.
  if (t.mode === 'live') return t.versionId;
  const [latest] = await tx
    .select({ id: versions.id })
    .from(versions)
    .where(eq(versions.documentId, t.documentId))
    .orderBy(desc(versions.versionNumber))
    .limit(1);
  if (!latest) return null;
  await tx
    .insert(threadPlacements)
    .values({ threadId, versionId: latest.id, anchor: isElementPathAnchor(t.anchor) ? t.anchor : null })
    .onConflictDoNothing();
  return latest.id;
}

const OPEN_THREADS_WHERE = (documentId: string) =>
  and(
    eq(threads.documentId, documentId),
    isNull(threads.resolvedAt),
    sql`EXISTS (SELECT 1 FROM comments c WHERE c.thread_id = ${threads.id} AND c.deleted_at IS NULL)`,
  );

/** The text of the versions the document's open threads were started on. Read
 *  before the publish transaction opens so blob reads stay out of it; a thread
 *  started in between is read on demand by `carryOpenThreads`. */
export async function loadCarryOrigins(
  storage: Storage,
  documentId: string,
): Promise<Map<string, BodyText>> {
  const origins = await db
    .selectDistinct({ id: threads.versionId, storageKey: versions.storageKey })
    .from(threads)
    .innerJoin(versions, eq(versions.id, threads.versionId))
    .where(OPEN_THREADS_WHERE(documentId));
  const texts = new Map<string, BodyText>();
  for (const o of origins) texts.set(o.id, bodyText(await new Response(await storage.get(o.storageKey)).text()));
  return texts;
}

/**
 * Adds a placement on `versionId` for every open thread of the document that
 * still has a live comment, matching each from the anchor it was started with.
 * Element anchors carry over unchanged: the companion checks the element's
 * content hash and marks the thread unplaced when it differs.
 */
export async function carryOpenThreads(
  tx: Tx,
  storage: Storage,
  args: { documentId: string; versionId: string; html: string; origins: Map<string, BodyText> },
): Promise<void> {
  const open = await tx
    .select({
      id: threads.id,
      anchor: threads.anchor,
      originVersionId: threads.versionId,
      originStorageKey: versions.storageKey,
    })
    .from(threads)
    .innerJoin(versions, eq(versions.id, threads.versionId))
    .where(OPEN_THREADS_WHERE(args.documentId));
  if (open.length === 0) return;

  const target = bodyText(args.html);
  const rows: { threadId: string; versionId: string; anchor: AnchorData | null }[] = [];
  for (const t of open) {
    let anchor: AnchorData | null = null;
    if (isElementPathAnchor(t.anchor)) {
      anchor = t.anchor;
    } else if (isTextRangeAnchor(t.anchor)) {
      let origin = args.origins.get(t.originVersionId);
      if (!origin) {
        origin = bodyText(await new Response(await storage.get(t.originStorageKey)).text());
        args.origins.set(t.originVersionId, origin);
      }
      anchor = placeTextRange(t.anchor, origin, target);
    }
    rows.push({ threadId: t.id, versionId: args.versionId, anchor });
  }
  await tx.insert(threadPlacements).values(rows);
}
