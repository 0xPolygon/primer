// Event wakes across replicas. Another replica's commit never calls this
// process's notifyEventsCommitted, so these tests write event rows straight
// through SQL (as that replica would) and rely on the wake poller alone.
import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { createApp } from '../app.ts';
import { db } from '../db/client.ts';
import { events } from '../db/schema.ts';
import { eq } from 'drizzle-orm';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { asUser } from '../test/harness.ts';
import { uploadFixture } from '../routes/upload.testlib.ts';
import { startEventWakePoller, subscribeDocWakes, subscribeOwnerWakes } from './events.ts';

const OWNER = 'mock-user-1';
const POLL = { intervalMs: 30, jitterMs: 0 };
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withApp<T>(fn: (app: ReturnType<typeof createApp>, documentId: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-cross-process-'));
  try {
    const app = createApp({ storage: new FilesystemStorage(root), notifier: new NoopNotifier() });
    const { documentId } = await uploadFixture(app);
    await db.delete(events).where(eq(events.documentId, documentId));
    return await fn(app, documentId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** An event committed by "another replica": plain SQL, no local wake. */
async function remoteEvent(documentId: string, n: number): Promise<number> {
  const [row] = (await db.execute(sql`
    INSERT INTO events (document_id, author_id, audience, namespace, type, payload)
    VALUES (${documentId}, ${OWNER}, 'author', 'remote', 'ping', ${JSON.stringify({ n })}::jsonb)
    RETURNING id
  `)) as unknown as { id: number | string }[];
  return Number(row.id);
}

describe('event wakes across replicas', () => {
  it('wakes a stream when another process commits an event', async () => {
    await withApp(async (_app, documentId) => {
      const wake = vi.fn();
      const off = subscribeDocWakes(documentId, wake);
      const offOwner = subscribeOwnerWakes(OWNER, wake);
      const stop = startEventWakePoller(POLL);
      try {
        await settle(150); // the poller has taken its starting cursor
        await remoteEvent(documentId, 1);
        await vi.waitFor(() => expect(wake).toHaveBeenCalled(), { timeout: 500, interval: 20 });
      } finally {
        stop();
        off();
        offOwner();
      }
    });
  });

  it('delivers a lone remote event with no later event behind it', async () => {
    await withApp(async (_app, documentId) => {
      const wake = vi.fn();
      const off = subscribeDocWakes(documentId, wake);
      const stop = startEventWakePoller(POLL);
      try {
        await settle(150);
        // Taking the baseline wakes streams that opened before it was read.
        expect(wake).toHaveBeenCalledTimes(1);
        wake.mockClear();
        await remoteEvent(documentId, 1);
        await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1), { timeout: 500, interval: 20 });
        // Nothing new: no further wakes for the same event.
        await settle(200);
        expect(wake).toHaveBeenCalledTimes(1);
      } finally {
        stop();
        off();
      }
    });
  });

  it('a reconnect with Last-Event-ID gets each event exactly once', async () => {
    await withApp(async (app, documentId) => {
      const stop = startEventWakePoller(POLL);
      const read = async (res: Response, wanted: number, ms = 3000): Promise<number[]> => {
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        const ids: number[] = [];
        let buffer = '';
        const deadline = Date.now() + ms;
        try {
          while (ids.length < wanted && Date.now() < deadline) {
            const next = await Promise.race([reader.read(), settle(deadline - Date.now()).then(() => null)]);
            if (!next || next.done) break;
            buffer += decoder.decode(next.value, { stream: true });
            for (let sep = buffer.indexOf('\n\n'); sep !== -1; sep = buffer.indexOf('\n\n')) {
              const idLine = buffer.slice(0, sep).split('\n').find((l) => l.startsWith('id:'));
              buffer = buffer.slice(sep + 2);
              if (idLine) ids.push(Number(idLine.slice(3).trim()));
            }
          }
        } finally {
          await reader.cancel();
        }
        return ids;
      };
      try {
        await settle(150);
        const first = await app.request(`/api/documents/${documentId}/events/stream`, { headers: asUser(OWNER) });
        const a = await remoteEvent(documentId, 1);
        expect(await read(first, 1)).toEqual([a]);

        // Two events land while the client is disconnected.
        const b = await remoteEvent(documentId, 2);
        const c = await remoteEvent(documentId, 3);

        const second = await app.request(`/api/documents/${documentId}/events/stream`, {
          headers: { ...asUser(OWNER), 'Last-Event-ID': String(a) },
        });
        const d = settle(100).then(() => remoteEvent(documentId, 4));
        expect(await read(second, 3)).toEqual([b, c, await d]);
      } finally {
        stop();
      }
    });
  });
});
