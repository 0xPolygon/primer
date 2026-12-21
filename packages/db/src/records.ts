import type { PrimerEventPayloads, PrimerEventType } from '@polygonlabs/primer-api-types';

import { PRIMER_EVENT_NAMESPACE } from '@polygonlabs/primer-api-types';

import type { EventAuthor, EventWireRow, Tx } from './events.ts';
import type { DatabaseInternals } from './internal.ts';

import { insertEventRows } from './events.ts';

// The write record: a change to who can see or do something, and every other
// write whose record no returned column carries, is recorded as one event in
// the server-only `primer` namespace, carrying `via`. Audience `author`: the
// acting principal and the document owner read it.

export interface ChangeRecord<T extends PrimerEventType = PrimerEventType> {
  documentId: string;
  /** The version the change concerns, when there is one. */
  versionId?: string;
  type: T;
  payload: PrimerEventPayloads[T];
}

export type RecordChange = <T extends PrimerEventType>(record: ChangeRecord<T>) => void;

/** Runs `fn` in a transaction and writes the records it adds in that same
 *  transaction, after `fn`'s own statements, so a change never commits
 *  without its record. After commit each record row goes to
 *  onCommittedEvents, one call per row in the order recorded; on rollback
 *  none does. Package-private: only a write method's own body uses it, and no
 *  transaction leaves the package. */
export async function transactionWithRecords<T>(
  { db, onCommittedEvents }: DatabaseInternals,
  { author, fn }: { author: EventAuthor; fn: (tx: Tx, record: RecordChange) => Promise<T> },
): Promise<T> {
  let records: ChangeRecord[] = [];
  let written: EventWireRow[] = [];
  const value = await db.transaction(async (tx) => {
    records = [];
    written = [];
    const result = await fn(tx, (r) => {
      records.push(r);
    });
    for (const r of records) {
      written.push(
        ...(await insertEventRows(tx, {
          documentId: r.documentId,
          author,
          batch: [
            {
              namespace: PRIMER_EVENT_NAMESPACE,
              type: r.type,
              audience: 'author',
              payloadJson: JSON.stringify(r.payload),
              versionId: r.versionId ?? null,
            },
          ],
        })),
      );
    }
    return result;
  });
  for (const row of written) onCommittedEvents(row.documentId, [row]);
  return value;
}
