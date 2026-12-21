import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';

import type { DocumentDetailResponse, UploadResponse, DocumentPatchRequest, VersionsListResponse } from '@polygonlabs/primer-api-types';

import { AddVersionResponse } from '@polygonlabs/primer-api-types';

import type {App} from '../test/credentials.ts';

import { createApp } from '../app.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { db } from '../db/client.ts';
import { documents, documentViews, versions, users, documentCollaborators, externalShares } from '../db/schema.ts';
import { generateShareToken } from '../external/tokens.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { bearer, seedGrant, seedKey, withCredentialApp  } from '../test/credentials.ts';
import { CSRF_HEADERS, asUser, asUserJson } from '../test/harness.ts';

async function uploadFixture(app: ReturnType<typeof createApp>): Promise<UploadResponse> {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
  fd.append('title', 'Fixture');
  fd.append('description', 'desc');
  const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
  return (await res.json()) as UploadResponse;
}

describe('GET /api/documents/:docId', () => {
  it('returns document + latest version summaries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-docread-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const res = await app.request(`/api/documents/${upload.documentId}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as DocumentDetailResponse;

      expect(body.document.id).toBe(upload.documentId);
      expect(body.document.title).toBe('Fixture');
      expect(body.document.description).toBe('desc');
      expect(body.document.uploaderDisplayName).toBe('Mock User');
      expect(body.document.visibility).toBe('org');
      expect(body.latestVersion.id).toBe(upload.versionId);
      expect(body.latestVersion.versionNumber).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 404 for an unknown id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-docread-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const res = await app.request('/api/documents/01234567-89ab-cdef-0123-456789abcdef');
      expect(res.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GET /api/documents/:docId — view tracking', () => {
  it('upserts document_views on every hit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-docview-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const r1 = await app.request(`/api/documents/${upload.documentId}`);
      expect(r1.status).toBe(200);
      const rows1 = await db
        .select()
        .from(documentViews)
        .where(eq(documentViews.documentId, upload.documentId));
      expect(rows1).toHaveLength(1);
      const firstViewedAt = rows1[0].viewedAt;

      await new Promise((r) => setTimeout(r, 50));
      const r2 = await app.request(`/api/documents/${upload.documentId}`);
      expect(r2.status).toBe(200);
      const rows2 = await db
        .select()
        .from(documentViews)
        .where(eq(documentViews.documentId, upload.documentId));
      expect(rows2).toHaveLength(1);
      expect(rows2[0].viewedAt.getTime()).toBeGreaterThan(firstViewedAt.getTime());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GET /api/documents/:docId — soft-delete visibility', () => {
  it('returns 404 when the document is soft-deleted, even for the uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-softdelete-test-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      // Soft-delete via direct DB write.
      await db
        .update(documents)
        .set({ deletedAt: new Date() })
        .where(eq(documents.id, upload.documentId));

      const res = await app.request(`/api/documents/${upload.documentId}`);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe('not_found');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not upsert document_views for a soft-deleted doc', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-softdelete-views-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      await db
        .update(documents)
        .set({ deletedAt: new Date() })
        .where(eq(documents.id, upload.documentId));

      await app.request(`/api/documents/${upload.documentId}`);

      const rows = await db
        .select()
        .from(documentViews)
        .where(eq(documentViews.documentId, upload.documentId));
      expect(rows).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('PATCH /api/documents/:docId', () => {
  it('updates title by uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-doc-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const body: DocumentPatchRequest = { title: 'New Title' };
      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      const out = (await res.json()) as { id: string; title: string };
      expect(out.title).toBe('New Title');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('updates description (including null to clear)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-desc-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const r1 = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'Updated desc' }),
      });
      expect(r1.status).toBe(200);
      expect(((await r1.json()) as { description: string | null }).description).toBe('Updated desc');

      const r2 = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ description: null }),
      });
      expect(r2.status).toBe(200);
      expect(((await r2.json()) as { description: string | null }).description).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 400 when body is empty (no fields)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-empty-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_body');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 400 for empty title after trim', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-empty-title-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '   ' }),
      });
      expect(res.status).toBe(400);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 403 when not uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-403-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const otherUserId = 'other-user-patch';
      await db
        .insert(users)
        .values({ id: otherUserId, email: 'op@p.t', displayName: 'OtherP' })
        .onConflictDoNothing();
      const docId = uuidv7();
      const versionId = uuidv7();
      await db.insert(documents).values({
        id: docId,
        title: 'Theirs',
        description: null,
        uploaderId: otherUserId,
      });
      await db.insert(versions).values({
        id: versionId,
        documentId: docId,
        versionNumber: 1,
        storageKey: `v1/${versionId}.html`,
        sizeBytes: 0,
        versionNote: null,
      });

      const res = await app.request(`/api/documents/${docId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Sneaky' }),
      });
      expect(res.status).toBe(403);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 404 when soft-deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-404-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);
      await db
        .update(documents)
        .set({ deletedAt: new Date() })
        .where(eq(documents.id, upload.documentId));

      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Cant edit' }),
      });
      expect(res.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('DELETE /api/documents/:docId', () => {
  it('soft-deletes by uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-delete-doc-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const res = await app.request(`/api/documents/${upload.documentId}`, { method: 'DELETE', headers: CSRF_HEADERS });
      expect(res.status).toBe(200);
      const out = (await res.json()) as { id: string; deletedAt: string };
      expect(out.id).toBe(upload.documentId);
      expect(typeof out.deletedAt).toBe('string');

      const [row] = await db
        .select({ deletedAt: documents.deletedAt })
        .from(documents)
        .where(eq(documents.id, upload.documentId));
      expect(row.deletedAt).not.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is idempotent on already-deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-delete-idempotent-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      await app.request(`/api/documents/${upload.documentId}`, { method: 'DELETE', headers: CSRF_HEADERS });
      const res = await app.request(`/api/documents/${upload.documentId}`, { method: 'DELETE', headers: CSRF_HEADERS });
      expect(res.status).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 403 when not uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-delete-403-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const otherUserId = 'other-user-delete';
      await db.insert(users).values({ id: otherUserId, email: 'od@p.t', displayName: 'OtherD' }).onConflictDoNothing();
      const docId = uuidv7();
      await db.insert(documents).values({
        id: docId,
        title: 'Theirs',
        description: null,
        uploaderId: otherUserId,
      });

      const res = await app.request(`/api/documents/${docId}`, { method: 'DELETE', headers: CSRF_HEADERS });
      expect(res.status).toBe(403);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});


function buildVersionFormData(html: string, versionNote?: string): FormData {
  const fd = new FormData();
  fd.append('file', new Blob([html], { type: 'text/html' }), 'v2.html');
  if (versionNote !== undefined) fd.append('versionNote', versionNote);
  return fd;
}

describe('POST /api/documents/:docId/versions', () => {
  it('adds a new version with version_number incremented', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-addver-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const fd = buildVersionFormData(
        '<html><body><h1>V2</h1></body></html>',
        'second version'
      );
      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: CSRF_HEADERS,
        body: fd,
      });
      expect(res.status).toBe(201);
      const out = (await res.json()) as AddVersionResponse;
      expect(out.versionNumber).toBe(2);
      expect(out.url).toBe(`/d/${upload.documentId}`);

      const allVersions = await db
        .select()
        .from(versions)
        .where(eq(versions.documentId, upload.documentId));
      expect(allVersions).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 404 when doc is soft-deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-addver-404-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);
      await db.update(documents).set({ deletedAt: new Date() }).where(eq(documents.id, upload.documentId));

      const fd = buildVersionFormData('<html><body></body></html>');
      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: CSRF_HEADERS,
        body: fd,
      });
      expect(res.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 403 when not uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-addver-403-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const otherUserId = 'other-user-addver';
      await db.insert(users).values({ id: otherUserId, email: 'oa@p.t', displayName: 'OtherA' }).onConflictDoNothing();
      const docId = uuidv7();
      const versionId = uuidv7();
      await db.insert(documents).values({
        id: docId,
        title: 'Theirs',
        description: null,
        uploaderId: otherUserId,
      });
      await db.insert(versions).values({
        id: versionId,
        documentId: docId,
        versionNumber: 1,
        storageKey: `v1/${versionId}.html`,
        sizeBytes: 0,
        versionNote: null,
      });

      const fd = buildVersionFormData('<html><body></body></html>');
      const res = await app.request(`/api/documents/${docId}/versions`, {
        method: 'POST',
        headers: CSRF_HEADERS,
        body: fd,
      });
      expect(res.status).toBe(403);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects too_large / bad_extension via the existing upload validators', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-addver-bad-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const big = 'x'.repeat(10 * 1024 * 1024 + 1);
      const fd = new FormData();
      fd.append('file', new Blob([big], { type: 'text/html' }), 'big.html');
      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: CSRF_HEADERS,
        body: fd,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('too_large');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('converts a .md file to HTML when adding a new version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-addver-md-'));
    try {
      const storage = new FilesystemStorage(root);
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const md = '---\ntitle: ignored\n---\n\n# v2\n\nNew content.';
      const fd = new FormData();
      fd.append('file', new Blob([md], { type: 'text/markdown' }), 'notes.md');

      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: CSRF_HEADERS,
        body: fd,
      });
      expect(res.status).toBe(201);
      const out = (await res.json()) as AddVersionResponse;
      expect(out.versionNumber).toBe(2);

      const versionRows = await db
        .select()
        .from(versions)
        .where(eq(versions.id, out.versionId));
      expect(versionRows).toHaveLength(1);

      const stream = await storage.get(versionRows[0].storageKey);
      const reader = stream.getReader();
      let combined = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        combined += new TextDecoder().decode(value);
      }
      expect(combined).toContain('<h1>v2</h1>');
      expect(combined).toContain('<p>New content.</p>');
      expect(combined).toContain('data-theme="light"');
      // Primer-authored Markdown carries the theme-ownership marker.
      expect(combined).toContain('data-primer-theme="managed"');
      expect(combined).toContain('<script src="/companion/v1.js"');
      expect(combined).not.toContain('---'); // frontmatter stripped
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GET /api/documents/:docId/versions', () => {
  it('returns all versions ordered by versionNumber DESC', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-listver-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      // Add v2 + v3 via direct DB inserts so this test doesn't depend on
      // the POST endpoint.
      const v2Id = uuidv7();
      const v3Id = uuidv7();
      await db.insert(versions).values([
        {
          id: v2Id,
          documentId: upload.documentId,
          versionNumber: 2,
          storageKey: `v1/${v2Id}.html`,
          sizeBytes: 100,
          versionNote: 'second',
        },
        {
          id: v3Id,
          documentId: upload.documentId,
          versionNumber: 3,
          storageKey: `v1/${v3Id}.html`,
          sizeBytes: 200,
          versionNote: null,
        },
      ]);

      const res = await app.request(`/api/documents/${upload.documentId}/versions`);
      expect(res.status).toBe(200);
      const out = (await res.json()) as VersionsListResponse;
      expect(out.versions.map((v) => v.versionNumber)).toEqual([3, 2, 1]);
      expect(out.versions[1].versionNote).toBe('second');
      expect(out.versions[0].versionNote).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 404 when doc is soft-deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-listver-404-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);
      await db.update(documents).set({ deletedAt: new Date() }).where(eq(documents.id, upload.documentId));

      const res = await app.request(`/api/documents/${upload.documentId}/versions`);
      expect(res.status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GET /api/documents/:docId — uploaderId in response', () => {
  it('includes uploaderId in the document detail body', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-uploaderid-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);
      const res = await app.request(`/api/documents/${upload.documentId}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { document: { uploaderId: string } };
      expect(body.document.uploaderId).toBe('mock-user-1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('POST /api/documents/:docId/restore', () => {
  it('clears deletedAt when called within 30 days', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-restore-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      await db
        .update(documents)
        .set({ deletedAt: new Date() })
        .where(eq(documents.id, upload.documentId));

      const res = await app.request(`/api/documents/${upload.documentId}/restore`, { method: 'POST', headers: CSRF_HEADERS });
      expect(res.status).toBe(200);

      const [row] = await db
        .select({ deletedAt: documents.deletedAt })
        .from(documents)
        .where(eq(documents.id, upload.documentId));
      expect(row.deletedAt).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 409 when deleted more than 30 days ago', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-restore-expired-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      await db
        .update(documents)
        .set({ deletedAt: thirtyOneDaysAgo })
        .where(eq(documents.id, upload.documentId));

      const res = await app.request(`/api/documents/${upload.documentId}/restore`, { method: 'POST', headers: CSRF_HEADERS });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('restore_window_expired');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('is idempotent on live doc (200, no change)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-restore-live-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);

      const res = await app.request(`/api/documents/${upload.documentId}/restore`, { method: 'POST', headers: CSRF_HEADERS });
      expect(res.status).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns 403 when not uploader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-restore-403-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const otherUserId = 'other-user-restore';
      await db.insert(users).values({ id: otherUserId, email: 'or@p.t', displayName: 'OtherR' }).onConflictDoNothing();
      const docId = uuidv7();
      await db.insert(documents).values({
        id: docId,
        title: 'Theirs',
        description: null,
        uploaderId: otherUserId,
        deletedAt: new Date(),
      });

      const res = await app.request(`/api/documents/${docId}/restore`, { method: 'POST', headers: CSRF_HEADERS });
      expect(res.status).toBe(403);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function withMultiUserApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-docs-multi-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: mockMultiResolver,
    }));
    await db.insert(users).values([
      { id: 'mock-user-1', email: 'one@p.t', displayName: 'User One' },
      { id: 'mock-user-2', email: 'two@p.t', displayName: 'User Two' },
    ]).onConflictDoNothing();
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('doc access under visibility + collaborators', () => {
  it('GET private doc as non-collab returns 404', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);          // owned by mock-user-1
      await db.update(documents)
        .set({ visibility: 'private' })
        .where(eq(documents.id, upload.documentId));
      const res = await app.request(
        `/api/documents/${upload.documentId}`,
        { headers: asUser('mock-user-2') },
      );
      expect(res.status).toBe(404);
    });
  });

  it('GET private doc as commenter collab returns 200', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.update(documents)
        .set({ visibility: 'private' })
        .where(eq(documents.id, upload.documentId));
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'commenter',
        grantedBy: 'mock-user-1',
      });
      const res = await app.request(
        `/api/documents/${upload.documentId}`,
        { headers: asUser('mock-user-2') },
      );
      expect(res.status).toBe(200);
    });
  });

  it('POST version as editor collab returns 201', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'editor',
        grantedBy: 'mock-user-1',
      });
      const fd = new FormData();
      fd.append('file', new Blob(['<html><body><h1>v2</h1></body></html>'], { type: 'text/html' }), 'v2.html');
      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: asUser('mock-user-2'),
        body: fd,
      });
      expect(res.status).toBe(201);
    });
  });

  it('POST version as commenter collab returns 403', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'commenter',
        grantedBy: 'mock-user-1',
      });
      const fd = new FormData();
      fd.append('file', new Blob(['<html><body></body></html>'], { type: 'text/html' }), 'v.html');
      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: asUser('mock-user-2'),
        body: fd,
      });
      expect(res.status).toBe(403);
    });
  });

  it('GET private doc as responder returns 200 with myRole responder', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.update(documents)
        .set({ visibility: 'private' })
        .where(eq(documents.id, upload.documentId));
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'responder',
        grantedBy: 'mock-user-1',
      });
      const res = await app.request(
        `/api/documents/${upload.documentId}`,
        { headers: asUser('mock-user-2') },
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as { myRole?: string }).myRole).toBe('responder');
    });
  });

  it('POST version as responder collab returns 403', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'responder',
        grantedBy: 'mock-user-1',
      });
      const fd = new FormData();
      fd.append('file', new Blob(['<html><body></body></html>'], { type: 'text/html' }), 'v.html');
      const res = await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: asUser('mock-user-2'),
        body: fd,
      });
      expect(res.status).toBe(403);
    });
  });

  it('PATCH title as responder returns 403', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'responder',
        grantedBy: 'mock-user-1',
      });
      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...asUser('mock-user-2'), 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Renamed' }),
      });
      expect(res.status).toBe(403);
    });
  });

  it('DELETE as editor collab returns 403 (manage is owner-only)', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'editor',
        grantedBy: 'mock-user-1',
      });
      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'DELETE',
        headers: asUser('mock-user-2'),
      });
      expect(res.status).toBe(403);
    });
  });
});

describe('PATCH /api/documents/:docId visibility', () => {
  it('owner can flip visibility to private', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ visibility: 'private' }),
      });
      expect(res.status).toBe(200);
      const patchBody = (await res.json()) as { visibility: 'org' | 'private' };
      expect(patchBody.visibility).toBe('private');
      const [row] = await db
        .select({ visibility: documents.visibility })
        .from(documents)
        .where(eq(documents.id, upload.documentId));
      expect(row.visibility).toBe('private');
    });
  });

  it('editor collab CANNOT flip visibility (canManage owner-only)', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'editor',
        grantedBy: 'mock-user-1',
      });
      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: asUserJson('mock-user-2'),
        body: JSON.stringify({ visibility: 'private' }),
      });
      expect(res.status).toBe(403);
    });
  });

  it('mixed body (title + visibility) requires canManage', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      await db.insert(documentCollaborators).values({
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'editor',
        grantedBy: 'mock-user-1',
      });
      // Editor can PATCH title alone (canEdit)…
      const okRes = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: asUserJson('mock-user-2'),
        body: JSON.stringify({ title: 'Edited by editor' }),
      });
      expect(okRes.status).toBe(200);
      // …but not title + visibility (mixed body is manage).
      const denyRes = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: asUserJson('mock-user-2'),
        body: JSON.stringify({ title: 'Sneak', visibility: 'private' }),
      });
      expect(denyRes.status).toBe(403);
    });
  });

  it('invalid visibility value → 400', async () => {
    await withMultiUserApp(async (app) => {
      const upload = await uploadFixture(app);
      const res = await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ visibility: 'public' }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_body');
    });
  });
});

describe('GET /api/documents/:docId — externallyShared flag', () => {
  it('reports externallyShared on the document payload', async () => {
    await withMultiUserApp(async (app) => {
      const { documentId } = await uploadFixture(app);

      const before = await app.request(`/api/documents/${documentId}`, { headers: asUser('mock-user-1') });
      expect(((await before.json()) as { document: { externallyShared: boolean } }).document.externallyShared).toBe(false);

      await db.insert(externalShares).values({
        id: uuidv7(), documentId, shareToken: generateShareToken(), createdBy: 'mock-user-1',
      });

      const after = await app.request(`/api/documents/${documentId}`, { headers: asUser('mock-user-1') });
      expect(((await after.json()) as { document: { externallyShared: boolean } }).document.externallyShared).toBe(true);
    });
  });
});

async function uploadWith(app: App, headers: Record<string, string>, visibility?: string): Promise<Response> {
  const fd = new FormData();
  fd.append('file', new Blob(['<html><body><p>x</p></body></html>'], { type: 'text/html' }), 'r.html');
  fd.append('title', 'Created');
  if (visibility !== undefined) fd.append('visibility', visibility);
  const { 'content-type': _json, ...rest } = headers;
  return app.request('/api/upload', { method: 'POST', headers: rest, body: fd });
}

async function visibilityOf(documentId: string): Promise<string> {
  const [row] = await db.select({ visibility: documents.visibility }).from(documents).where(eq(documents.id, documentId));
  return row.visibility;
}

describe('private by default, org on request', () => {
  it('creates private through an authorization unless it asks for org with the share scope', async () => {
    await withCredentialApp(async (app) => {
      const sharing = bearer(await seedGrant('mock-user-1', 'Agent platform', ['read', 'write', 'share']));
      const noShare = bearer(await seedGrant('mock-user-1', 'padd', ['read', 'write']));

      const plain = await uploadWith(app, sharing);
      expect(plain.status).toBe(200);
      const privateId = ((await plain.json()) as UploadResponse).documentId;
      expect(await visibilityOf(privateId)).toBe('private');

      const org = await uploadWith(app, sharing, 'org');
      expect(await visibilityOf(((await org.json()) as UploadResponse).documentId)).toBe('org');

      const refused = await uploadWith(app, noShare, 'org');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: 'insufficient_scope', scope: 'share' });
      expect(refused.headers.get('www-authenticate')).toBe('Bearer error="insufficient_scope", scope="share"');

      const session = await uploadWith(app, CSRF_HEADERS);
      expect(await visibilityOf(((await session.json()) as UploadResponse).documentId)).toBe('org');

      const viaMcp = async (args: Record<string, unknown>): Promise<string> => {
        const res = await app.request('/mcp', {
          method: 'POST',
          headers: { ...sharing, accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'primer_create_document', arguments: { title: 'M', content: '<p>x</p>', format: 'html', ...args } },
          }),
        });
        const data = (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).pop()!;
        const result = JSON.parse(data.slice('data: '.length)) as { result: { content: { text: string }[] } };
        return (JSON.parse(result.result.content[0].text) as { documentId: string }).documentId;
      };
      expect(await visibilityOf(await viaMcp({}))).toBe('private');
      expect(await visibilityOf(await viaMcp({ visibility: 'org' }))).toBe('org');

      const patch = (headers: Record<string, string>, visibility: string) =>
        app.request(`/api/documents/${privateId}`, { method: 'PATCH', headers, body: JSON.stringify({ visibility }) });
      expect((await patch(noShare, 'org')).status).toBe(403);
      expect((await patch(noShare, 'private')).status).toBe(200);

      // `share` alone publishes; it edits nothing else.
      const shareOnly = bearer(await seedGrant('mock-user-1', 'publisher', ['share']));
      const published = await patch(shareOnly, 'org');
      expect(published.status).toBe(200);
      expect(await published.json()).toEqual({ id: privateId, visibility: 'org' });
      const retitle = await app.request(`/api/documents/${privateId}`, {
        method: 'PATCH',
        headers: shareOnly,
        body: JSON.stringify({ title: 'x' }),
      });
      expect(await retitle.json()).toMatchObject({ error: 'insufficient_scope', scope: 'write' });
    });
  });
});

describe('restore with an external share', () => {
  it('also needs share_external when an unrevoked share would come back', async () => {
    await withCredentialApp(async (app) => {
      const { documentId } = await uploadFixture(app);
      const share = await app.request(`/api/documents/${documentId}/external-share`, {
        method: 'POST',
        headers: asUserJson('mock-user-1'),
        body: '{}',
      });
      expect(share.status).toBe(201);
      expect((await app.request(`/api/documents/${documentId}`, { method: 'DELETE', headers: asUserJson('mock-user-1') })).status).toBe(200);

      const restore = (token: string) =>
        app.request(`/api/documents/${documentId}/restore`, { method: 'POST', headers: bearer(token) });
      const deleteOnly = await seedKey('mock-user-1', 'cleanup', ['documents:delete']);
      const refused = await restore(deleteOnly.token);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: 'insufficient_scope', scope: 'share_external' });
      const [still] = await db.select({ deletedAt: documents.deletedAt }).from(documents).where(eq(documents.id, documentId));
      expect(still.deletedAt).not.toBeNull();

      const both = await seedKey('mock-user-1', 'cleanup', ['documents:delete', 'documents:share_external']);
      expect((await restore(both.token)).status).toBe(200);
      const [back] = await db.select({ deletedAt: documents.deletedAt }).from(documents).where(eq(documents.id, documentId));
      expect(back.deletedAt).toBeNull();
    });
  });
});

describe('PATCH /api/documents/:docId — refusals keep their exact status and body', () => {
  async function patchRaw(body: string): Promise<Response> {
    const root = await mkdtemp(join(tmpdir(), 'primer-patch-refusal-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);
      return await app.request(`/api/documents/${upload.documentId}`, {
        method: 'PATCH',
        headers: { ...CSRF_HEADERS, 'content-type': 'application/json' },
        body,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    ['malformed JSON', '{not json', '{"error":"invalid_body","message":"JSON parse failed"}'],
    ['a title that is not a string', '{"title":5}', '{"error":"invalid_body","message":"title must be a string"}'],
    ['a null title', '{"title":null}', '{"error":"invalid_body","message":"title must be a string"}'],
    ['a title empty after trimming', '{"title":"   "}', '{"error":"invalid_body","message":"title must be 1–200 chars"}'],
    ['a title over 200 chars', JSON.stringify({ title: 'x'.repeat(201) }), '{"error":"invalid_body","message":"title must be 1–200 chars"}'],
    ['a description over 2000 chars', JSON.stringify({ description: 'x'.repeat(2001) }), '{"error":"invalid_body","message":"description must be ≤2000 chars"}'],
    ['a description that is not a string', '{"description":5}', '{"error":"invalid_body","message":"description must be string or null"}'],
    ['an unknown visibility', '{"visibility":"public"}', '{"error":"invalid_body","message":"visibility must be \'org\' or \'private\'"}'],
    ['no known field', '{"other":1}', '{"error":"invalid_body","message":"Provide title, description, or visibility."}'],
    ['an array body', '[]', '{"error":"invalid_body","message":"Provide title, description, or visibility."}'],
    ['a string body', '"abc"', '{"error":"invalid_body","message":"Provide title, description, or visibility."}'],
    // A null body answered 500 before it was validated; it is now a body with no fields.
    ['a null body', 'null', '{"error":"invalid_body","message":"Provide title, description, or visibility."}'],
    ['a bad title before a bad visibility', '{"visibility":"x","title":5}', '{"error":"invalid_body","message":"title must be a string"}'],
    ['a bad description before a bad visibility', '{"visibility":"x","description":5}', '{"error":"invalid_body","message":"description must be string or null"}'],
  ])('answers %s with 400 and its own message', async (_name, body, expected) => {
    const res = await patchRaw(body);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(expected);
  });

  it('trims the title and clears a blank description', async () => {
    const res = await patchRaw(JSON.stringify({ title: '  Trimmed  ', description: '   ' }));
    expect(res.status).toBe(200);
    const out = z.object({ title: z.string(), description: z.string().nullable() }).parse(await res.json());
    expect(out.title).toBe('Trimmed');
    expect(out.description).toBeNull();
  });
});

describe('POST /api/documents/:docId/versions — form refusals keep their exact status and body', () => {
  async function postForm(fd: FormData): Promise<Response> {
    const root = await mkdtemp(join(tmpdir(), 'primer-addver-refusal-'));
    try {
      const app = createApp(testAppDeps({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() }));
      const upload = await uploadFixture(app);
      return await app.request(`/api/documents/${upload.documentId}/versions`, {
        method: 'POST',
        headers: CSRF_HEADERS,
        body: fd,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('answers a version note over 500 chars with 400 and its own message', async () => {
    const res = await postForm(buildVersionFormData('<html><body><p>v2</p></body></html>', 'x'.repeat(501)));
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"error":"invalid_body","message":"versionNote must be ≤500 chars"}');
  });

  it('answers a file field that is not a file as a missing file', async () => {
    const fd = new FormData();
    fd.append('file', '<html><body></body></html>');
    const res = await postForm(fd);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"error":"missing_file","message":"A file is required."}');
  });

  it('checks the file before the version note', async () => {
    const fd = new FormData();
    fd.append('file', 'not a file');
    fd.append('versionNote', 'x'.repeat(501));
    const res = await postForm(fd);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"error":"missing_file","message":"A file is required."}');
  });

  it('ignores a version note that is not a string', async () => {
    const fd = buildVersionFormData('<html><body><p>v2</p></body></html>');
    fd.append('versionNote', new Blob(['note'], { type: 'text/plain' }), 'note.txt');
    const res = await postForm(fd);
    expect(res.status).toBe(201);
    const out = AddVersionResponse.parse(await res.json());
    const [row] = await db.select({ versionNote: versions.versionNote }).from(versions).where(eq(versions.id, out.versionId));
    expect(row?.versionNote).toBeNull();
  });
});
