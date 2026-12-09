import { describe, it, expect } from 'vitest';
import { parse, serialize } from 'parse5';
import {
  injectCompanionScript,
  injectStoragePolyfill,
  injectEventGuardShim,
  injectThemeOwnershipMarker,
  injectViewportMeta,
} from './inject.ts';
import { STORAGE_POLYFILL_JS } from './storagePolyfill.ts';

function inject(html: string): string {
  const doc = parse(html);
  injectCompanionScript(doc);
  return serialize(doc);
}

function injectMarker(html: string): string {
  const doc = parse(html);
  injectThemeOwnershipMarker(doc);
  return serialize(doc);
}

function injectPolyfill(html: string): string {
  const doc = parse(html);
  injectStoragePolyfill(doc);
  return serialize(doc);
}

function injectViewport(html: string): string {
  const doc = parse(html);
  injectViewportMeta(doc);
  return serialize(doc);
}

describe('injectCompanionScript', () => {
  it('adds the script tag as the last child of <body>', () => {
    const out = inject('<html><body><p>hi</p></body></html>');
    expect(out).toMatch(
      /<p>hi<\/p><script src="\/companion\/v1\.js\?v=[0-9a-f]{12}" defer=""><\/script><\/body>/
    );
  });

  it('works when source has no explicit <body> (parse5 normalizes)', () => {
    const out = inject('<p>standalone</p>');
    expect(out).toContain('<body>');
    expect(out).toContain('<script src="/companion/v1.js?v=');
  });

  it('adds exactly one script tag even when called once', () => {
    const out = inject('<html><body></body></html>');
    const matches = out.match(/<script src="\/companion\/v1\.js\?v=/g);
    expect(matches?.length).toBe(1);
  });
});

describe('injectStoragePolyfill', () => {
  it('inserts an inline <script> as the first child of <head>', () => {
    const out = injectPolyfill(
      '<html><head><title>T</title></head><body></body></html>'
    );
    // <head> opens, then immediately our inline <script> (no src/defer/async)
    expect(out).toMatch(/<head><script>/);
    // The <title> still follows, after our script.
    expect(out).toMatch(/<\/script><title>T<\/title>/);
  });

  it('embeds the polyfill source verbatim in the script body', () => {
    const out = injectPolyfill('<html><head></head><body></body></html>');
    expect(out).toContain(STORAGE_POLYFILL_JS);
  });

  it('emits the script without src, defer, or async attributes', () => {
    const out = injectPolyfill('<html><head></head><body></body></html>');
    // Match the polyfill script element (the only one with non-empty body).
    const match = out.match(/<head>(<script[^>]*>)/);
    expect(match).not.toBeNull();
    const openTag = match![1];
    expect(openTag).toBe('<script>');
    expect(openTag).not.toContain('src=');
    expect(openTag).not.toContain('defer');
    expect(openTag).not.toContain('async');
  });

  it('works when source has no explicit <head> (parse5 normalizes)', () => {
    const out = injectPolyfill('<p>standalone</p>');
    expect(out).toContain('<head>');
    expect(out).toContain(STORAGE_POLYFILL_JS);
    // Polyfill belongs in <head>, not <body>.
    expect(out).toMatch(/<head><script>[\s\S]*<\/script><\/head>/);
  });

  it('throws if the document tree has no <head>', () => {
    // parse5 always normalizes a <head>, so synthesize a head-less tree by
    // hand to confirm the guard fires. We construct a minimal doc with an
    // <html> that has no <head> child.
    const doc = parse('<html><body></body></html>');
    const html = doc.childNodes.find(
      (n) => (n as { tagName?: string }).tagName === 'html'
    ) as { childNodes: { tagName?: string }[] } | undefined;
    if (html) {
      html.childNodes = html.childNodes.filter((n) => n.tagName !== 'head');
    }
    expect(() =>
      injectStoragePolyfill(doc as Parameters<typeof injectStoragePolyfill>[0])
    ).toThrow(/no <head>/);
  });
});

describe('injectThemeOwnershipMarker', () => {
  it('sets data-primer-theme="managed" on the <html> element', () => {
    const out = injectMarker('<html><head></head><body></body></html>');
    expect(out).toMatch(/<html[^>]*data-primer-theme="managed"/);
  });

  it('preserves an existing data-theme while adding the ownership marker', () => {
    const out = injectMarker(
      '<html data-theme="light"><head></head><body></body></html>',
    );
    expect(out).toContain('data-theme="light"');
    expect(out).toContain('data-primer-theme="managed"');
  });

  it('is idempotent — does not add a second marker attribute', () => {
    const doc = parse('<html><head></head><body></body></html>');
    injectThemeOwnershipMarker(doc);
    injectThemeOwnershipMarker(doc);
    const out = serialize(doc);
    expect(out.match(/data-primer-theme=/g)?.length).toBe(1);
  });

  it('works when source has no explicit <html> (parse5 normalizes)', () => {
    const out = injectMarker('<p>standalone</p>');
    expect(out).toContain('data-primer-theme="managed"');
  });
});

describe('injectViewportMeta', () => {
  it('appends a responsive viewport meta to <head> when none is present', () => {
    const out = injectViewport('<html><head><title>T</title></head><body></body></html>');
    expect(out).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    // Appended after existing head content, keeping any <meta charset> early.
    expect(out).toMatch(/<title>T<\/title><meta name="viewport"/);
  });

  it('is a no-op when the artifact already declares a viewport', () => {
    const out = injectViewport(
      '<html><head><meta name="viewport" content="width=1024"></head><body></body></html>'
    );
    expect(out.match(/name="viewport"/g)?.length).toBe(1);
    expect(out).toContain('content="width=1024"');
  });

  it('matches an existing viewport meta case-insensitively', () => {
    const out = injectViewport(
      '<html><head><meta name="VIEWPORT" content="width=800"></head><body></body></html>'
    );
    expect(out.match(/name="viewport"/gi)?.length).toBe(1);
  });

  it('works when source has no explicit <head> (parse5 normalizes)', () => {
    const out = injectViewport('<p>standalone</p>');
    expect(out).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  });

  it('throws if the document tree has no <head>', () => {
    const doc = parse('<html><body></body></html>');
    const html = doc.childNodes.find(
      (n) => (n as { tagName?: string }).tagName === 'html'
    ) as { childNodes: { tagName?: string }[] } | undefined;
    if (html) {
      html.childNodes = html.childNodes.filter((n) => n.tagName !== 'head');
    }
    expect(() =>
      injectViewportMeta(doc as Parameters<typeof injectViewportMeta>[0])
    ).toThrow(/no <head>/);
  });
});

describe('injection composition', () => {
  it('produces head-polyfill + body-companion exactly once each', () => {
    const doc = parse('<html><head></head><body><p>hi</p></body></html>');
    injectStoragePolyfill(doc);
    injectCompanionScript(doc);
    const out = serialize(doc);
    // Polyfill is the FIRST child of <head>.
    expect(out).toMatch(/<head><script>/);
    expect(out).toContain(STORAGE_POLYFILL_JS);
    // Companion is the LAST child of <body>.
    expect(out).toMatch(
      /<p>hi<\/p><script src="\/companion\/v1\.js\?v=[0-9a-f]{12}" defer=""><\/script><\/body>/
    );
    // Exactly one of each.
    expect(out.match(/<script src="\/companion\/v1\.js\?v=/g)?.length).toBe(1);
    expect(
      out.match(new RegExp(STORAGE_POLYFILL_JS.split('\n')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))?.length,
    ).toBe(1);
  });
});

describe('injectEventGuardShim', () => {
  function injectGuard(html: string): string {
    const doc = parse(html);
    injectEventGuardShim(doc);
    return serialize(doc);
  }

  it('inserts an inline (parser-blocking) <script> as the first child of <head>', () => {
    const out = injectGuard('<html><head><title>t</title></head><body></body></html>');
    expect(out).toMatch(/<head><script>/);
    expect(out).toContain('Event.prototype');
    expect(out).toContain('eventPhase');
    // No src/defer/async — must run synchronously before artifact scripts.
    expect(out).not.toMatch(/<script[^>]*\bsrc=/i);
  });

  it('freezes only via the native descriptor (configurable:false, getter preserved)', () => {
    const out = injectGuard('<html><head></head><body></body></html>');
    expect(out).toContain('configurable: false');
    expect(out).toContain('MessageEvent.prototype');
  });
});

describe('full-pipeline head ordering', () => {
  it('the event-guard shim is head’s FIRST child — ahead of the storage polyfill and every artifact script', () => {
    const doc = parse('<html><head></head><body><script>window.x=1</script></body></html>');
    // Mirror htmlPipeline order: viewport, storage, guard (last unshift → first), companion.
    injectStoragePolyfill(doc);
    injectEventGuardShim(doc);
    injectCompanionScript(doc);
    const out = serialize(doc);
    // Unique markers: both shims are IIFEs opening with the same line, so
    // key on body identifiers unique to each.
    const guardIdx = out.indexOf('Event.prototype');
    const storageIdx = out.indexOf('makeStorage');
    const artifactIdx = out.indexOf('window.x=1');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(storageIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(storageIdx);
    expect(guardIdx).toBeLessThan(artifactIdx);
  });
});
