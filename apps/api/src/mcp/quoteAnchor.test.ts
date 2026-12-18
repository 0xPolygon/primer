import { describe, it, expect } from 'vitest';

import { quoteAnchor } from './quoteAnchor.ts';

const page = (body: string) => `<!doctype html><html><head><title>Repeated words</title></head><body>${body}</body></html>`;

describe('quoteAnchor', () => {
  it('anchors a quote that appears once, matching across whitespace and inline markup', () => {
    const res = quoteAnchor(page('<p>The hedge   runs\n<b>every</b> hour.</p>'), '  hedge runs every\thour ');
    expect(res).toEqual({
      ok: true,
      anchor: { type: 'text-range', selectorText: 'hedge runs every hour', prefix: '', suffix: '', containerPath: 'body' },
    });
  });

  it('refuses a quote that is not on the page', () => {
    expect(quoteAnchor(page('<p>The hedge runs every hour.</p>'), 'every minute')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('refuses a quote that appears more than once, counting each place', () => {
    const html = page('<p>Settle daily.</p><p>Settle daily, then report.</p><p>Settle daily.</p>');
    expect(quoteAnchor(html, 'Settle daily')).toEqual({ ok: false, reason: 'ambiguous', occurrences: 3 });
    expect(quoteAnchor(html, 'Settle daily, then')).toMatchObject({ ok: true });
  });

  it('reads only <body>: head text does not count as an occurrence', () => {
    expect(quoteAnchor(page('<p>Repeated words</p>'), 'Repeated words')).toMatchObject({ ok: true });
  });

  it('reads body script text, as the companion text walk does', () => {
    expect(quoteAnchor(page('<p>total</p><script>const total = 1;</script>'), 'total')).toEqual({
      ok: false,
      reason: 'ambiguous',
      occurrences: 2,
    });
  });

  it('refuses a quote that is only in text the page does not show', () => {
    expect(quoteAnchor(page('<p>sum</p><script>const total = 1;</script>'), 'total')).toEqual({ ok: false, reason: 'not_found' });
    expect(quoteAnchor(page('<p>sum</p><div hidden>total</div>'), 'total')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('refuses a quote that runs from one block into the next', () => {
    expect(quoteAnchor(page('<p>hedge</p><p>runs</p>'), 'hedgeruns')).toEqual({ ok: false, reason: 'not_found' });
    expect(quoteAnchor(page('<p>hedge</p>\n<p>runs</p>'), 'hedge runs')).toEqual({ ok: false, reason: 'not_found' });
    expect(quoteAnchor(page('<p>hedge</p>\n<p>runs</p>'), 'runs')).toMatchObject({ ok: true });
  });

  it('refuses a blank quote', () => {
    expect(quoteAnchor(page('<p>text</p>'), ' \n ')).toEqual({ ok: false, reason: 'not_found' });
  });
});
