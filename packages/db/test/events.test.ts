import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Provenance } from '@polygonlabs/primer-api-types';

import type { Database } from '../src/create.ts';
import type { EventRow } from '../src/events.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { transactionWithRecords } from '../src/records.ts';
import { documents, events, users } from '../src/schema.ts';

// The event writes on a real database. The route tests drive the batch insert
// and the list through HTTP; these cover what they cannot see: the stored
// jsonb text, a payload that is a JSON string, and the failure paths that no
// route reaches (a statement failing part-way through a transaction).

const published: { documentId: string; rows: EventRow[] }[] = [];
let database!: Database;
// The same database, with a hook that throws, as a failing listener would.
let throwing!: Database;
const userId = `events-test-${randomUUID()}`;
const documentId = randomUUID();
const via: Provenance = {
  principal: userId,
  kind: 'api_key',
  authId: 'key-1',
  label: 'a "quoted" label, ünïcode \u{2028}',
  agent: { id: 'agent-1', label: 'Agent' },
};
const author = { id: userId, via };

function probe(payload: unknown, type = 'probe') {
  return { namespace: 'test', type, audience: 'author' as const, payloadJson: JSON.stringify(payload), versionId: null };
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({
    url,
    onCommittedEvents: (id, rows) => {
      published.push({ documentId: id, rows });
    },
  });
  throwing = createDatabase({
    url,
    onCommittedEvents: () => {
      throw new Error('listener failed');
    },
  });
  const { db } = internalsOf(database);
  await db.insert(users).values({ id: userId, email: `${userId}@example.test`, displayName: 'Events Test' });
  await db.insert(documents).values({ id: documentId, title: 'Events test', uploaderId: userId });
});

beforeEach(() => {
  published.length = 0;
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(documents).where(eq(documents.id, documentId));
  await db.delete(users).where(eq(users.id, userId));
  await database.close();
  await throwing.close();
});

async function storedOfType(type: string): Promise<number> {
  const { db } = internalsOf(database);
  const rows = await db.select({ id: events.id }).from(events).where(and(eq(events.type, type), eq(events.documentId, documentId)));
  return rows.length;
}

describe('events.insertBatch', () => {
  // Defect caught: the payload or via serialized a second time on the way in
  // (stored as a JSON string holding the text instead of the value itself).
  it('stores payload and via as the jsonb of the serialized text', async () => {
    const payloads = [{ b: 1, a: [true, null, 'é \u{2028}'], nested: { z: 1.5e3 } }, '123', 'text', 42, null, []];
    const rows = await database.events.insertBatch({ documentId, author, events: payloads.map((p) => probe(p)) });
    const { db } = internalsOf(database);
    for (const [i, row] of rows.entries()) {
      const [stored] = await db
        .select({
          payload: sql`${events.payload}::text`.mapWith(String),
          expectedPayload: sql`${JSON.stringify(payloads[i])}::jsonb::text`.mapWith(String),
          via: sql`${events.via}::text`.mapWith(String),
          expectedVia: sql`${JSON.stringify(via)}::jsonb::text`.mapWith(String),
        })
        .from(events)
        .where(eq(events.id, row.id));
      expect(stored.payload, `payload ${i}`).equal(stored.expectedPayload);
      expect(stored.via).equal(stored.expectedVia);
    }
  });

  // Defect caught: the payload read through the jsonb column decoder, which
  // parses a JSON-string payload again ("123" would come back as 123).
  it('returns each payload as written, a JSON string included', async () => {
    const payloads = ['123', '{"a":1}', 'true', { a: '1' }];
    const written = await database.events.insertBatch({
      documentId,
      author,
      events: payloads.map((p) => probe(p, 'decode-probe')),
    });
    const page = await database.events.listPage({
      documentId,
      identity: { userId, isOwner: true, isCollaborator: false },
      filters: { type: 'decode-probe' },
      afterId: null,
      limit: 10,
    });
    expect(written.map((r) => r.payload)).deep.equal(payloads);
    expect(page.rows.map((r) => r.payload)).deep.equal(payloads);
  });

  // Defect caught: a batch that is not one transaction (an earlier event
  // stays when a later one fails), rows published although nothing
  // committed, or rows published before commit (a throwing listener would
  // then roll the batch back).
  it('stores and publishes nothing when an event in the batch fails, and publishes only after commit', async () => {
    const failing = { ...probe({ n: 2 }, 'rollback-probe'), versionId: randomUUID() };
    await expect(
      database.events.insertBatch({ documentId, author, events: [probe({ n: 1 }, 'rollback-probe'), failing] }),
    ).rejects.toThrow();
    expect(await storedOfType('rollback-probe')).equal(0);
    expect(published).deep.equal([]);

    await expect(
      throwing.events.insertBatch({ documentId, author, events: [probe({ n: 3 }, 'publish-throws-probe')] }),
    ).rejects.toThrow('listener failed');
    expect(await storedOfType('publish-throws-probe')).equal(1);
  });
});

describe('transactionWithRecords', () => {
  // Defect caught: record rows published before commit (a throwing listener
  // would then roll the change back) or when the transaction rolls back, or
  // published out of record order.
  it('publishes each record row after commit in record order, and nothing on rollback', async () => {
    await expect(
      transactionWithRecords(internalsOf(database), {
        author,
        fn: async (_tx, record) => {
          record({ documentId, type: 'document-deleted', payload: { title: 'kept' } });
          // A record for a document that does not exist fails its insert.
          record({ documentId: randomUUID(), type: 'document-restored', payload: { title: 'missing' } });
        },
      }),
    ).rejects.toThrow();
    expect(published).deep.equal([]);
    expect(await storedOfType('document-deleted')).equal(0);

    const value = await transactionWithRecords(internalsOf(database), {
      author,
      fn: async (_tx, record) => {
        record({ documentId, type: 'document-deleted', payload: { title: 'first' } });
        record({ documentId, type: 'document-restored', payload: { title: 'second' } });
        return 'done';
      },
    });
    expect(value).equal('done');
    expect(published.map((p) => p.rows.map((r) => r.type))).deep.equal([['document-deleted'], ['document-restored']]);
    expect(published.map((p) => p.rows[0].namespace)).deep.equal(['primer', 'primer']);
    expect(published[0].rows[0].id).lessThan(published[1].rows[0].id);

    await expect(
      transactionWithRecords(internalsOf(throwing), {
        author,
        fn: async (_tx, record) => {
          record({ documentId, type: 'version-added', payload: { versionNumber: 7 } });
        },
      }),
    ).rejects.toThrow('listener failed');
    expect(await storedOfType('version-added')).equal(1);
  });
});
