import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { seedCollaboratorRow, seedUserRows, setDocumentDeletedAt, setDocumentVisibility } from '@primer/db/testing';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import type { LibraryResponse, FolderDTO } from '@polygonlabs/primer-api-types';

import type { Notifier } from '../notifications/notifier.ts';

import { createApp } from '../app.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { asUser, asUserJson } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';
import { uploadFixture } from './upload.testlib.ts';

const db = getTestDatabase();

class NullNotifier implements Notifier {
  readonly emailEnabled = false;
  async notifyComment() {}
  async notifyCollaboratorAdded() {}
  async notifyExternalOtp() {}
  async notifyExternalFirstView() {}
}

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-library-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NullNotifier(),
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

async function makeFolder(app: ReturnType<typeof createApp>, userId: string, name: string): Promise<string> {
  const res = await app.request('/api/folders', {
    method: 'POST',
    headers: asUserJson(userId),
    body: JSON.stringify({ name }),
  });
  return ((await res.json()) as FolderDTO).id;
}

async function assignFolder(app: ReturnType<typeof createApp>, userId: string, docId: string, folderId: string | null) {
  await app.request(`/api/documents/${docId}/folder`, {
    method: 'PUT',
    headers: asUserJson(userId),
    body: JSON.stringify({ folderId }),
  });
}

/** Open a document as `userId`, which records a document_views row. */
async function viewDoc(app: ReturnType<typeof createApp>, userId: string, docId: string) {
  await app.request(`/api/documents/${docId}`, { headers: asUser(userId) });
}

describe('GET /api/library', () => {
  it('returns docs the caller uploaded', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const res = await app.request('/api/library', { headers: asUser('mock-user-1') });
      expect(res.status).toBe(200);
      const body = (await res.json()) as LibraryResponse;
      const mine = body.documents.find((d) => d.id === upload.documentId);
      expect(mine).toBeDefined();
      expect(mine?.ownership).toBe('mine');
      expect(mine?.folderId).toBeNull();
    });
  });

  it('org docs the caller never opened are NOT in their library', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const res = await app.request('/api/library', { headers: asUser('mock-user-2') });
      const body = (await res.json()) as LibraryResponse;
      expect(body.documents.find((d) => d.id === upload.documentId)).toBeUndefined();
    });
  });

  it('org docs appear with ownership=org once the caller opens them', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      await viewDoc(app, 'mock-user-2', upload.documentId);
      const res = await app.request('/api/library', { headers: asUser('mock-user-2') });
      const body = (await res.json()) as LibraryResponse;
      const other = body.documents.find((d) => d.id === upload.documentId);
      expect(other).toBeDefined();
      expect(other?.ownership).toBe('org');
    });
  });

  it('private doc: hidden from strangers, visible with ownership=collaborator to collaborators', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      await setDocumentVisibility({ database: db, documentId: upload.documentId, visibility: 'private' });

      const strangerRes = await app.request('/api/library', { headers: asUser('mock-user-2') });
      const strangerBody = (await strangerRes.json()) as LibraryResponse;
      expect(strangerBody.documents.find((d) => d.id === upload.documentId)).toBeUndefined();

      await seedCollaboratorRow({ database: db,
        id: uuidv7(),
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'commenter',
        grantedBy: 'mock-user-1',
      });
      const collabRes = await app.request('/api/library', { headers: asUser('mock-user-2') });
      const collabBody = (await collabRes.json()) as LibraryResponse;
      const found = collabBody.documents.find((d) => d.id === upload.documentId);
      expect(found?.ownership).toBe('collaborator');
    });
  });

  it("folderId reflects only the caller's assignment (no leakage)", async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const folderA = await makeFolder(app, 'mock-user-1', 'Research');
      await assignFolder(app, 'mock-user-1', upload.documentId, folderA);

      const bodyA = (await (await app.request('/api/library', { headers: asUser('mock-user-1') })).json()) as LibraryResponse;
      expect(bodyA.documents.find((d) => d.id === upload.documentId)?.folderId).toBe(folderA);

      // user-2 opens the org doc so it enters their library, then sees no folder assignment.
      await viewDoc(app, 'mock-user-2', upload.documentId);
      const bodyB = (await (await app.request('/api/library', { headers: asUser('mock-user-2') })).json()) as LibraryResponse;
      expect(bodyB.documents.find((d) => d.id === upload.documentId)?.folderId).toBeNull();
      expect(bodyB.folders).toEqual([]);
    });
  });

  it('folders[].docCount reflects caller assignments only', async () => {
    await withApp(async (app) => {
      const up1 = await uploadFixture(app);
      const up2 = await uploadFixture(app);
      const folderId = await makeFolder(app, 'mock-user-1', 'Research');
      await assignFolder(app, 'mock-user-1', up1.documentId, folderId);
      await assignFolder(app, 'mock-user-1', up2.documentId, folderId);

      const body = (await (await app.request('/api/library', { headers: asUser('mock-user-1') })).json()) as LibraryResponse;
      const f = body.folders.find((x) => x.id === folderId);
      expect(f?.docCount).toBe(2);
    });
  });

  it("recentlyDeleted returns only caller's own soft-deleted docs", async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      await setDocumentDeletedAt({ database: db, documentId: upload.documentId, deletedAt: new Date() });

      const mine = (await (await app.request('/api/library', { headers: asUser('mock-user-1') })).json()) as LibraryResponse;
      expect(mine.recentlyDeleted.find((d) => d.id === upload.documentId)).toBeDefined();

      const other = (await (await app.request('/api/library', { headers: asUser('mock-user-2') })).json()) as LibraryResponse;
      expect(other.recentlyDeleted.find((d) => d.id === upload.documentId)).toBeUndefined();
    });
  });

  it('soft-deleted docs are excluded from `documents`', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      await setDocumentDeletedAt({ database: db, documentId: upload.documentId, deletedAt: new Date() });
      const body = (await (await app.request('/api/library', { headers: asUser('mock-user-1') })).json()) as LibraryResponse;
      expect(body.documents.find((d) => d.id === upload.documentId)).toBeUndefined();
    });
  });

  it('folders[].docCount excludes docs the caller can no longer read', async () => {
    await withApp(async (app) => {
      // user-1 uploads an org doc and assigns it to their own folder; flipping it private
      // doesn't affect user-1 (still owner), so count should stay 1 for user-1.
      const upload = await uploadFixture(app);
      const folderId1 = await makeFolder(app, 'mock-user-1', 'Research');
      await assignFolder(app, 'mock-user-1', upload.documentId, folderId1);
      await setDocumentVisibility({ database: db, documentId: upload.documentId, visibility: 'private' });

      const body1 = (await (await app.request('/api/library', { headers: asUser('mock-user-1') })).json()) as LibraryResponse;
      expect(body1.folders.find((x) => x.id === folderId1)?.docCount).toBe(1);

      // user-2 uploads an org doc, assigns it to their own folder, then the doc is soft-deleted.
      // user-2's folder should report count 0 (doc is gone, unreadable).
      const up2 = await uploadFixture(app);
      const folderId2 = await makeFolder(app, 'mock-user-2', 'Reading');
      await assignFolder(app, 'mock-user-2', up2.documentId, folderId2);
      await setDocumentDeletedAt({ database: db, documentId: up2.documentId, deletedAt: new Date() });

      const body2 = (await (await app.request('/api/library', { headers: asUser('mock-user-2') })).json()) as LibraryResponse;
      expect(body2.folders.find((x) => x.id === folderId2)?.docCount).toBe(0);
    });
  });
});
