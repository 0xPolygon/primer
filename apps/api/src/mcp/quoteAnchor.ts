import type {DefaultTreeAdapterMap} from 'parse5';

import { parse, defaultTreeAdapter  } from 'parse5';

import type { TextRangeAnchor } from '@polygonlabs/primer-api-types';

export type QuoteAnchorResult =
  | { ok: true; anchor: TextRangeAnchor }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'ambiguous'; occurrences: number };

/** Elements whose text the companion's text walk reads but the page never shows. */
const UNRENDERED = new Set(['script', 'style', 'noscript', 'title']);

/** Elements that start a new line on the page, so a quote never runs across them. */
const BLOCKS = new Set(
  'address article aside blockquote br caption dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td tfoot th thead tr ul'.split(' '),
);

type Piece = { text: string; rendered: boolean } | { boundary: true };

function collectText(node: DefaultTreeAdapterMap['parentNode'], rendered: boolean, out: Piece[]): void {
  for (const child of defaultTreeAdapter.getChildNodes(node)) {
    if (defaultTreeAdapter.isTextNode(child)) out.push({ text: child.value, rendered });
    else if (defaultTreeAdapter.isElementNode(child)) {
      const block = BLOCKS.has(child.tagName);
      const hidden = UNRENDERED.has(child.tagName) || child.attrs.some((a) => a.name === 'hidden');
      if (block) out.push({ boundary: true });
      collectText(child, rendered && !hidden, out);
      if (block) out.push({ boundary: true });
    }
  }
}

/**
 * Every text node under <body> in document order, as the companion's text walk
 * of document.body reads it, with whitespace runs collapsed and the ends
 * trimmed. `rendered[i]` says whether code unit i is text the page shows;
 * `boundaries` holds the indexes where a block starts or ends.
 */
function bodyText(html: string): { text: string; rendered: boolean[]; boundaries: number[] } {
  const doc = parse(html);
  const htmlEl = defaultTreeAdapter.getChildNodes(doc).find(
    (n) => defaultTreeAdapter.isElementNode(n) && n.tagName === 'html',
  );
  const body =
    htmlEl && defaultTreeAdapter.isElementNode(htmlEl)
      ? defaultTreeAdapter.getChildNodes(htmlEl).find((n) => defaultTreeAdapter.isElementNode(n) && n.tagName === 'body')
      : undefined;
  if (!body || !defaultTreeAdapter.isElementNode(body)) {
    throw new Error('document has no <body> after parse5 normalization');
  }
  const pieces: Piece[] = [];
  collectText(body, true, pieces);

  let text = '';
  const rendered: boolean[] = [];
  const boundaries: number[] = [];
  for (const seg of pieces) {
    if ('boundary' in seg) {
      boundaries.push(text.length);
      continue;
    }
    for (let i = 0; i < seg.text.length; i++) {
      const ch = seg.text[i];
      if (/\s/.test(ch)) {
        if (text.length === 0 || text.endsWith(' ')) continue;
        text += ' ';
      } else {
        text += ch;
      }
      rendered.push(seg.rendered);
    }
  }
  if (text.endsWith(' ')) {
    text = text.slice(0, -1);
    rendered.pop();
  }
  return { text, rendered, boundaries };
}

/**
 * Anchor a comment on a quote from a stored version. The anchor uses the
 * text-pattern shape (containerPath + prefix/selectorText/suffix), which the
 * companion resolves on the rendered page by a whitespace-normalized text
 * search over <body>. The quote must occur exactly once, within one block of
 * text the page shows, so the comment lands where the caller meant it.
 */
export function quoteAnchor(html: string, quote: string): QuoteAnchorResult {
  const needle = quote.replace(/\s+/g, ' ').trim();
  if (needle.length === 0) return { ok: false, reason: 'not_found' };
  const body = bodyText(html);

  const hits: number[] = [];
  for (let at = body.text.indexOf(needle); at !== -1; at = body.text.indexOf(needle, at + 1)) hits.push(at);
  if (hits.length > 1) return { ok: false, reason: 'ambiguous', occurrences: hits.length };
  if (hits.length === 0) return { ok: false, reason: 'not_found' };
  const [start, end] = [hits[0], hits[0] + needle.length];
  if (body.rendered.slice(start, end).includes(false) || body.boundaries.some((b) => b > start && b < end)) {
    return { ok: false, reason: 'not_found' };
  }

  return {
    ok: true,
    anchor: { type: 'text-range', selectorText: needle, prefix: '', suffix: '', containerPath: 'body' },
  };
}
