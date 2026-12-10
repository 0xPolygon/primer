import { describe, expect, it } from 'vitest';
import { readPids, stampPage } from './stamp.ts';

describe('stampPage', () => {
  it('stamps a paragraph and never a button, a link or anything inside an interactive element', () => {
    const page = `<!doctype html><html><head><title>T</title></head><body>
  <p>Read me</p>
  <button onclick="go()">Click</button>
  <a href="https://example.com">Link</a>
  <button><span>Inside a button</span></button>
  <div role="button">Fake button</div>
  <div onclick="x()"><span>Handler child</span></div>
  <div contenteditable="true">Editable</div>
  <label>Name</label><select><option>One</option></select><details><summary>More</summary></details>
  <textarea>Typed</textarea>
  <button data-pid="p9">Stray pid</button>
</body></html>`;
    const { stamped, pids } = stampPage(page);
    expect(pids.map((p) => [p.pid, p.tag, p.text])).toEqual([['p1', 'p', 'Read me']]);
    // The only change is the paragraph's pid, and the stray pid on the button is removed.
    expect(stamped).toBe(page.replace('<p>', '<p data-pid="p1">').replace(' data-pid="p9"', ''));
    expect(readPids(stamped)).toEqual(pids);
  });

  it('removes a pid from <html> and <body> so the bridge never writes into them', () => {
    const { stamped, pids } = stampPage('<!doctype html><html data-pid="p1"><head></head><body data-pid="p2"><p>Hi</p></body></html>');
    expect(stamped).not.toContain('<html data-pid');
    expect(stamped).not.toContain('<body data-pid');
    expect(pids.map((p) => p.text)).toEqual(['Hi']);
  });
});
