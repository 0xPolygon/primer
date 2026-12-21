import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readDocumentFolders, seedCollaboratorRow, seedUserRows, setDocumentDeletedAt, setDocumentVisibility } from '@primer/db/testing';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import type { FolderDTO } from '@polygonlabs/primer-api-types';

import type { Notifier } from '../notifications/notifier.ts';

import { createApp } from '../app.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { asUserJson } from '../test/harness.ts';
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
  const root = await mkdtemp(join(tmpdir(), 'primer-docfolder-'));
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

describe('PUT /api/documents/:docId/folder', () => {
  it('assigns caller\'s folder to a doc they own (204)', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const folderId = await makeFolder(app, 'mock-user-1', 'Research');
      const res = await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId }),
      });
      expect(res.status).toBe(204);

      const rows = await readDocumentFolders({ database: db, userId: 'mock-user-1' });
      expect(rows).toHaveLength(1);
      expect(rows[0].folderId).toBe(folderId);
      expect(rows[0].documentId).toBe(upload.documentId);
    });
  });

  it('re-assigns via UPSERT (single-home invariant)', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const first = await makeFolder(app, 'mock-user-1', 'Research');
      const second = await makeFolder(app, 'mock-user-1', 'Q3 planning');
      await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId: first }),
      });
      const res = await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId: second }),
      });
      expect(res.status).toBe(204);
      const rows = await readDocumentFolders({ database: db, userId: 'mock-user-1' });
      expect(rows).toHaveLength(1);
      expect(rows[0].folderId).toBe(second);
    });
  });

  it('unassigns when folderId is null', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const folderId = await makeFolder(app, 'mock-user-1', 'Research');
      await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId }),
      });
      const res = await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId: null }),
      });
      expect(res.status).toBe(204);
      const rows = await readDocumentFolders({ database: db, userId: 'mock-user-1' });
      expect(rows).toHaveLength(0);
    });
  });

  it('403 when the folder belongs to a different user', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const otherFolder = await makeFolder(app, 'mock-user-2', 'Their folder');
      const res = await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId: otherFolder }),
      });
      expect(res.status).toBe(403);
    });
  });

  it('404 when caller cannot read the doc (private, not owner, not collaborator)', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      await setDocumentVisibility({ database: db, documentId: upload.documentId, visibility: 'private' });
      const folderId = await makeFolder(app, 'mock-user-2', 'Research');
      const res = await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-2'),
        body: JSON.stringify({ folderId }),
      });
      expect(res.status).toBe(404);
    });
  });

  it('works for a collaborator on a private doc', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      await setDocumentVisibility({ database: db, documentId: upload.documentId, visibility: 'private' });
      const collabId = uuidv7();
      await seedCollaboratorRow({
        database: db,
        id: collabId,
        documentId: upload.documentId,
        userId: 'mock-user-2',
        role: 'commenter',
        grantedBy: 'mock-user-1',
      });
      expect(collabId).toBeTruthy();
      const folderId = await makeFolder(app, 'mock-user-2', 'Research');
      const res = await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-2'),
        body: JSON.stringify({ folderId }),
      });
      expect(res.status).toBe(204);
    });
  });

  it('folder assignment persists across soft-delete + restore', async () => {
    await withApp(async (app) => {
      const upload = await uploadFixture(app);
      const folderId = await makeFolder(app, 'mock-user-1', 'Research');
      await app.request(`/api/documents/${upload.documentId}/folder`, {
        method: 'PUT',
        headers: asUserJson('mock-user-1'),
        body: JSON.stringify({ folderId }),
      });
      // soft-delete
      await setDocumentDeletedAt({ database: db, documentId: upload.documentId, deletedAt: new Date() });
      // restore
      await setDocumentDeletedAt({ database: db, documentId: upload.documentId, deletedAt: null });
      const rows = await readDocumentFolders({ database: db, userId: 'mock-user-1' });
      expect(rows).toHaveLength(1);
      expect(rows[0].folderId).toBe(folderId);
    });
  });
});

// Each refused body gets today's answer, pinned as a literal: the status and
// the exact body a client sees, whatever the schema's own error says.
describe('PUT /api/documents/:docId/folder refusals', () => {
  it('answers every refused body with 400 invalid_body, before checking the document', async () => {
    await withApp(async (app) => {
      // The document does not exist: the body is refused before the 404 check.
      const refused = ['{not json', 'null', '"x"', '[]', '{}', JSON.stringify({ folderId: 7 })];
      for (const body of refused) {
        const res = await app.request(`/api/documents/${uuidv7()}/folder`, {
          method: 'PUT',
          headers: asUserJson('mock-user-1'),
          body,
        });
        expect(res.status, body).toBe(400);
        expect(await res.json(), body).toEqual({ error: 'invalid_body' });
      }
    });
  });
});
