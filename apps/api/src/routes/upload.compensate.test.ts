import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import { createApp } from '../app.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { CSRF_HEADERS } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';

// The test Database, with the write that stores a new document failing.
function failingDatabase() {
  const database = getTestDatabase();
  return {
    ...database,
    documents: {
      ...database.documents,
      createWithFirstVersion: async () => {
        throw new Error('forced DB failure');
      },
    },
  };
}

describe('POST /api/upload — DB failure triggers compensating delete', () => {
  it('removes the storage file when the DB transaction throws', async () => {
    const root = await mkdtemp(join(tmpdir(), 'primer-comp-test-'));
    try {
      const storage = new FilesystemStorage(root);
      const app = createApp(testAppDeps({ storage, notifier: new NoopNotifier(), db: failingDatabase() }));

      const fd = new FormData();
      fd.append('file', new Blob(['<html><body></body></html>'], { type: 'text/html' }), 'r.html');
      fd.append('title', 't');

      const res = await app.request('/api/upload', { method: 'POST', headers: CSRF_HEADERS, body: fd });
      expect(res.status).toBe(500);

      // The v1/ directory may exist (mkdir was called) but must contain no files —
      // the compensating delete removed the uploaded file.
      let v1Entries: string[] = [];
      try {
        v1Entries = await readdir(join(root, 'v1'));
      } catch {
        // Directory doesn't exist at all — also fine.
      }
      expect(v1Entries).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
