import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readVersions, seedCollaboratorRow, seedUserRows, setDocumentDeletedAt, setDocumentVisibility } from '@primer/db/testing';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import { createApp } from '../app.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { CSRF_HEADERS, asUser } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';
import { ARTIFACT_CSP } from './versionContent.ts';

const db = getTestDatabase();

async function upload(app: ReturnType<typeof createApp>): Promise<string> {
  const fd = new FormData();
  fd.append(
    'file',
    new Blob(['<html><body><h1>Sample</h1></body></html>'], { type: 'text/html' }),
    'r.html'
  );
  fd.append('title', 'Sample');
  const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
  const body = (await res.json()) as { versionId: string };
  return body.versionId;
}

describe('GET /api/versions/:versionId/content', () => {
  it('serves the stored HTML with the locked CSP, frame-ancestors, and content-type', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-vc-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const versionId = await upload(app);

      const res = await app.request(`/api/versions/${versionId}/content`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('content-security-policy')).toBe(ARTIFACT_CSP);
      // Sandboxed even when opened top-level, with no same-origin or popups.
      expect(ARTIFACT_CSP).toContain('sandbox allow-scripts allow-forms allow-modals allow-downloads');
      expect(ARTIFACT_CSP).not.toMatch(/allow-same-origin|allow-popups/);
      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');

      const html = await res.text();
      expect(html).toContain('<h1>Sample</h1>');
      expect(html).toContain('<script src="/companion/v1.js"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 404 for an unknown version id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-vc-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const res = await app.request('/api/versions/01234567-89ab-cdef-0123-456789abcdef/content');
      expect(res.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 404 for a version whose document has been soft-deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-vc-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const versionId = await upload(app);

      // Look up the document id via the version row, then soft-delete it.
      const [vRow] = await readVersions({ database: db, id: versionId });
      await setDocumentDeletedAt({ database: db, documentId: vRow.documentId, deletedAt: new Date() });

      const res = await app.request(`/api/versions/${versionId}/content`);
      expect(res.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// helper reusing the same multi-user pattern as documents.test.ts
async function withMultiUserApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-vc-multi-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: mockMultiResolver,
    }));
    await seedUserRows({ database: db, rows: [
      { id: 'mock-user-1', email: 'one@p.t', displayName: 'User One' },
      { id: 'mock-user-2', email: 'two@p.t', displayName: 'User Two' },
    ], onConflict: 'ignore' });
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function uploadFixture(app: ReturnType<typeof createApp>) {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
  fd.append('title', 'Fixture');
  const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
  return (await res.json()) as { documentId: string; versionId: string };
}

describe('GET /api/versions/:versionId/content under visibility + collab', () => {
  it('private doc + non-collab: 404', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      const [v] = await readVersions({ database: db, documentId: upload.documentId });
      await setDocumentVisibility({ database: db, documentId: upload.documentId, visibility: 'private' });
      const res = await app.request(`/api/versions/${v.id}/content`, {
        headers: asUser('mock-user-2'),
      });
      expect(res.status).toBe(404);
    });
  });

  it('private doc + commenter collab: 200', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      const [v] = await readVersions({ database: db, documentId: upload.documentId });
      await setDocumentVisibility({ database: db, documentId: upload.documentId, visibility: 'private' });
      await seedCollaboratorRow({ database: db,
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'commenter',
        grantedBy: 'mock-user-1',
      });
      const res = await app.request(`/api/versions/${v.id}/content`, {
        headers: asUser('mock-user-2'),
      });
      expect(res.status).toBe(200);
    });
  });
});
