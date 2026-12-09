import { describe, it, expect } from 'vitest';
import { createApp } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { companionScript } from '../companion/asset.ts';

describe('GET /companion/v1.js', () => {
  it('serves the companion stub with javascript content-type', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-comp-route-'));
    try {
      const app = createApp({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() });
      const res = await app.request('/companion/v1.js');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-cache');
      const body = await res.text();
      expect(body).toContain('[primer/companion]'); // tag emitted by the v1 IIFE
      // Sanity: the Mermaid hooks are present in the served bytes.
      expect(body).toContain('findMermaidBlocks');
      expect(body).toContain('renderAllMermaidBlocks');
      expect(body).toContain('reRenderMermaidForTheme');
      expect(body).toContain('/companion/mermaid-v');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('caches the hashed URL pages load for good, and revalidates any other', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-comp-route-'));
    try {
      const app = createApp({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() });
      const { url, hash } = companionScript();
      const current = await app.request(url);
      expect(current.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      const stale = await app.request('/companion/v1.js?v=000000000000', { headers: { 'if-none-match': `"${hash}"` } });
      expect(stale.status).toBe(304);
      expect(stale.headers.get('cache-control')).toBe('no-cache');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
