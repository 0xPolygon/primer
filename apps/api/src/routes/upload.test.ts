import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';

import type { UploadResponse } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { db } from '../db/client.ts';
import { documents, versions } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { CSRF_HEADERS } from '../test/harness.ts';
import { STORAGE_POLYFILL_JS } from '../upload/storagePolyfill.ts';

async function withTmpStorage<T>(
  fn: (storage: FilesystemStorage, root: string) => Promise<T>
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-upload-test-'));
  try {
    return await fn(new FilesystemStorage(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function buildFormData(html: string, title: string, description?: string): FormData {
  const fd = new FormData();
  fd.append('file', new Blob([html], { type: 'text/html' }), 'report.html');
  fd.append('title', title);
  if (description) fd.append('description', description);
  return fd;
}

describe('POST /api/upload — happy path', () => {
  it('persists doc + version and stores the transformed HTML', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const fd = buildFormData(
        '<html><body><h1>Hi</h1><iframe src="x"></iframe></body></html>',
        'My Report'
      );

      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(200);
      const body = (await res.json()) as UploadResponse;
      expect(body.url).toBe(`/d/${body.documentId}`);

      const docRows = await db.select().from(documents).where(eq(documents.id, body.documentId));
      expect(docRows).toHaveLength(1);
      expect(docRows[0]).toMatchObject({
        title: 'My Report',
        uploaderId: 'mock-user-1',
      });

      const versionRows = await db.select().from(versions).where(eq(versions.id, body.versionId));
      expect(versionRows).toHaveLength(1);
      expect(versionRows[0]).toMatchObject({
        documentId: body.documentId,
        versionNumber: 1,
      });

      const stream = await storage.get(versionRows[0].storageKey);
      const reader = stream.getReader();
      let combined = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        combined += new TextDecoder().decode(value);
      }
      expect(combined).toContain('<h1>Hi</h1>');
      expect(combined).not.toContain('<iframe');
      expect(combined).toContain('<script src="/companion/v1.js"');
      expect(combined).toContain(STORAGE_POLYFILL_JS);
      // Raw HTML owns its own theme — no Primer theme-ownership marker.
      expect(combined).not.toContain('data-primer-theme');
    });
  });
});

describe('POST /api/upload — error paths', () => {
  it('rejects oversize file with too_large', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const big = 'x'.repeat(10 * 1024 * 1024 + 1);
      const fd = buildFormData(big, 't');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'too_large' });
    });
  });

  it('rejects missing title', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const fd = buildFormData('<html></html>', '   ');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'missing_title' });
    });
  });

  it('rejects bad extension', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const fd = new FormData();
      fd.append('file', new Blob(['<html></html>'], { type: 'text/html' }), 'report.txt');
      fd.append('title', 't');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'bad_extension' });
    });
  });

  it('rejects bad content-type', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const fd = new FormData();
      fd.append('file', new Blob(['<html></html>'], { type: 'application/pdf' }), 'r.html');
      fd.append('title', 't');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'bad_content_type' });
    });
  });

  it('rejects missing file', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const fd = new FormData();
      fd.append('title', 't');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'missing_file' });
    });
  });

  it('rejects empty (unparseable) HTML', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const fd = buildFormData('', 't');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'parse_failed' });
    });
  });
});

describe('POST /api/upload — markdown', () => {
  it('converts a .md upload to HTML and stores it as an artifact', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const md = '---\ntitle: From Frontmatter\n---\n\n# Hello\n\nWorld.';
      const fd = new FormData();
      fd.append('file', new Blob([md], { type: 'text/markdown' }), 'notes.md');
      fd.append('title', 'My Title'); // multipart title wins over frontmatter
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(200);
      const body = (await res.json()) as UploadResponse;

      const docRows = await db.select().from(documents).where(eq(documents.id, body.documentId));
      expect(docRows[0].title).toBe('My Title');

      const versionRows = await db.select().from(versions).where(eq(versions.id, body.versionId));
      const stream = await storage.get(versionRows[0].storageKey);
      const reader = stream.getReader();
      let combined = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        combined += new TextDecoder().decode(value);
      }
      expect(combined).toContain('<h1>Hello</h1>');
      expect(combined).toContain('<p>World.</p>');
      expect(combined).toContain('data-theme="light"');
      // Primer authored this HTML, so it carries the theme-ownership marker
      // that lets the companion follow the app's light/dark theme.
      expect(combined).toContain('data-primer-theme="managed"');
      expect(combined).toContain('<script src="/companion/v1.js"'); // companion still injected
      expect(combined).toContain(STORAGE_POLYFILL_JS); // polyfill on markdown path too
      expect(combined).not.toContain('---'); // frontmatter stripped
    });
  });

  it('rejects an empty-body markdown upload', async () => {
    await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const md = '---\ntitle: empty\n---\n';
      const fd = new FormData();
      fd.append('file', new Blob([md], { type: 'text/markdown' }), 'empty.md');
      fd.append('title', 't');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'parse_failed' });
    });
  });
});

// The route's refusals of its form fields. Each body is a literal: it is the
// exact response clients receive today, so a change to it fails here.
describe('POST /api/upload — form refusals', () => {
  const INVALID_VISIBILITY = {
    error: 'invalid_body',
    message: "visibility must be 'org' or 'private'"
  };

  async function post(body: FormData | string, headers: Record<string, string> = {}): Promise<Response> {
    return await withTmpStorage(async (storage) => {
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      return await app.request('/api/upload', {
        method: 'POST',
        headers: { ...CSRF_HEADERS, ...headers },
        body
      });
    });
  }

  it('refuses a visibility other than org or private', async () => {
    const fd = buildFormData('<html><body>x</body></html>', 't');
    fd.append('visibility', 'public');
    const res = await post(fd);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_VISIBILITY);
  });

  it('refuses an empty visibility', async () => {
    const fd = buildFormData('<html><body>x</body></html>', 't');
    fd.append('visibility', '');
    const res = await post(fd);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_VISIBILITY);
  });

  it('refuses a visibility sent as a file part', async () => {
    const fd = buildFormData('<html><body>x</body></html>', 't');
    fd.append('visibility', new Blob(['org'], { type: 'text/plain' }), 'v.txt');
    const res = await post(fd);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_VISIBILITY);
  });

  it('checks visibility before the file and title', async () => {
    const fd = new FormData();
    fd.append('visibility', 'public');
    const res = await post(fd);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(INVALID_VISIBILITY);
  });

  it('treats a file sent as a text field as no file', async () => {
    const fd = new FormData();
    fd.append('file', '<html><body>x</body></html>');
    fd.append('title', 't');
    const res = await post(fd);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'missing_file', message: 'A file is required.' });
  });

  it('treats a title sent as a file part as no title', async () => {
    const fd = new FormData();
    fd.append('file', new Blob(['<html><body>x</body></html>'], { type: 'text/html' }), 'r.html');
    fd.append('title', new Blob(['t'], { type: 'text/plain' }), 't.txt');
    const res = await post(fd);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'missing_title', message: 'Title is required.' });
  });

  it('reads a body that is not a form as an empty form', async () => {
    const res = await post(JSON.stringify({ title: 't', visibility: 'public' }), {
      'content-type': 'application/json'
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'missing_file', message: 'A file is required.' });
  });
});
