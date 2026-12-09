import { beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createApp } from '../app.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import type { DocumentDetailResponse, UploadResponse } from '@polygonlabs/primer-api-types';
import { CSRF_HEADERS, sessionUser } from '../test/harness.ts';
import { parseDocumentMode } from '../lib/documentMode.ts';
import { buildMcpToolHandlers } from '../mcp/tools.ts';

// y/hub is configured; a new live document's content is seeded into its room.
const seeded = vi.hoisted(() => [] as { documentId: string; creatorId: string; markdown: string }[]);
vi.mock('../live/hub-client.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../live/hub-client.ts')>()),
  hubConfigured: () => true,
}));
vi.mock('../live/service.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../live/service.ts')>()),
  seedLiveDoc: async (documentId: string, creator: { id: string }, markdown: string) => {
    seeded.push({ documentId, creatorId: creator.id, markdown });
  },
}));

function form(mode?: string): FormData {
  const fd = new FormData();
  fd.append('file', new Blob(['# Hello\n\nbody'], { type: 'text/markdown' }), 'a.md');
  fd.append('title', 'Mode test');
  if (mode !== undefined) fd.append('mode', mode);
  return fd;
}

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-mode-test-'));
  try {
    return await fn(createApp({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('documents.mode', () => {
  beforeEach(() => void (seeded.length = 0));

  it('an upload without a mode is immutable, as existing REST and stdio clients expect', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: form() });
      expect(res.status).toBe(200);
      const { documentId } = (await res.json()) as UploadResponse;
      expect(seeded).toEqual([]);
      const detail = await app.request(`/api/documents/${documentId}`);
      expect(((await detail.json()) as DocumentDetailResponse).document.mode).toBe('immutable');
    });
  });

  it('only hosted MCP (liveByDefault) makes an omitted mode live', () => {
    expect(parseDocumentMode(undefined, 'html', true)).toEqual({ ok: true, mode: 'immutable' });
    expect(parseDocumentMode(undefined, 'html', true, true)).toEqual({ ok: true, mode: 'live' });
    expect(parseDocumentMode(undefined, 'text', true, true)).toEqual({ ok: true, mode: 'immutable' });
    expect(parseDocumentMode(undefined, 'markdown', false, true)).toEqual({ ok: true, mode: 'immutable' });
  });

  it('hosted MCP creates Markdown live when it omits mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-mode-mcp-'));
    try {
      const handlers = buildMcpToolHandlers({ storage: new FilesystemStorage(root), notifier: new NoopNotifier(), apiBaseUrl: 'https://primer.example.com' });
      const user = sessionUser({ id: 'mock-user-1', email: 'mock-user-1@x.test', displayName: 'mock-user-1' });
      const created = await handlers.primer_create_document({ title: 'Agent doc', content: '# hi', format: 'markdown' }, user);
      const { documentId } = JSON.parse(created.content[0].text) as { documentId: string };
      const [row] = await db.select({ mode: documents.mode }).from(documents).where(eq(documents.id, documentId));
      expect(row.mode).toBe('live');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('creating a live document seeds it with its content as its creator', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: form('live') });
      expect(res.status).toBe(200);
      const { documentId } = (await res.json()) as UploadResponse;
      expect(seeded).toEqual([{ documentId, creatorId: 'mock-user-1', markdown: '# Hello\n\nbody' }]);
      const detail = await app.request(`/api/documents/${documentId}`);
      expect(((await detail.json()) as DocumentDetailResponse).document.mode).toBe('live');
    });
  });

  it('creating an immutable document keeps it immutable; an unknown mode is refused', async () => {
    await withApp(async (app) => {
      const ok = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: form('immutable') });
      const { documentId } = (await ok.json()) as UploadResponse;
      const detail = await app.request(`/api/documents/${documentId}`);
      expect(((await detail.json()) as DocumentDetailResponse).document.mode).toBe('immutable');

      const bad = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: form('draft') });
      expect(bad.status).toBe(400);
    });
  });

  it('a live HTML page whose text y/hub refuses fails the upload loudly and creates nothing', async () => {
    await withApp(async (app) => {
      // y/hub reads as configured here, but no hub answers.
      const html = new FormData();
      html.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'a.html');
      html.append('title', 'Unseeded page');
      html.append('mode', 'live');
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: html });
      expect(res.status).toBe(500);
      expect(await db.select().from(documents).where(eq(documents.title, 'Unseeded page'))).toEqual([]);
    });
  });

  it('an existing document (a row written without a mode) reads as immutable', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: form() });
      const { documentId } = (await res.json()) as UploadResponse;
      // Rows that predate the column take the column default; mimic one.
      await db.execute(sqlReset(documentId));
      const [row] = await db.select({ mode: documents.mode }).from(documents).where(eq(documents.id, documentId));
      expect(row.mode).toBe('immutable');
      const detail = await app.request(`/api/documents/${documentId}`);
      expect(((await detail.json()) as DocumentDetailResponse).document.mode).toBe('immutable');
    });
  });
});

import { sql } from 'drizzle-orm';
function sqlReset(id: string) {
  return sql`UPDATE documents SET mode = DEFAULT WHERE id = ${id}`;
}
