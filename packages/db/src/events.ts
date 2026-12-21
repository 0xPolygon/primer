import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';

import type {
  EventAudience,
  EventRowDTO,
  Provenance,
  ProvenanceDTO,
} from '@polygonlabs/primer-api-types';

import { PRIMER_EVENT_NAMESPACE } from '@polygonlabs/primer-api-types';

import type { DatabaseInternals } from './internal.ts';

import { documents, events, versions } from './schema.ts';

/** A transaction opened on the package's client. Package-private. */
export type Tx = Parameters<Parameters<DatabaseInternals['db']['transaction']>[0]>[0];

/** The principal an event is written for: its author id, and the
 *  authorization it came through. */
export interface EventAuthor {
  id: string;
  via: Provenance;
}

/** One event ready to insert. `payloadJson` is the payload already
 *  serialized, so the stored value is exactly the text whose size was
 *  checked. */
/** An event in the published shape, with the audience the column stores. */
export type EventWireRow = Omit<EventRowDTO, 'audience'> & { audience: EventAudience };

export interface EventToInsert {
  namespace: string;
  type: string;
  audience: EventAudience;
  payloadJson: string;
  versionId: string | null;
}

/** The caller's read identity, for audience scoping. */
export interface EventReadScope {
  userId: string;
  isOwner: boolean;
  isCollaborator: boolean;
}

export interface EventsModule {
  /** Inserts a validated batch in ONE transaction, in array order. Sequential
   *  inserts inside the transaction guarantee strictly increasing (not
   *  necessarily contiguous) ids in array order, and commit makes all rows
   *  visible together — the atomicity that lets a consumer split an oversized
   *  logical write across several events without losing all-or-nothing. The
   *  committed rows go to onCommittedEvents; nothing does on rollback. */
  insertBatch(params: {
    documentId: string;
    author: EventAuthor;
    events: EventToInsert[];
  }): Promise<EventWireRow[]>;
  /** One bounded page of ascending-id rows the identity may read, and
   *  whether more remain. */
  listPage(params: {
    documentId: string;
    identity: EventReadScope;
    /** Exact namespace, or `prefix/*` for the namespace and every
     *  sub-namespace beneath it; unset reads every namespace except Primer's
     *  own. */
    filters: { namespace?: string; type?: string };
    /** Rows with an id strictly greater than this. */
    afterId: number | null;
    /** Only rows that declared this version. */
    versionId?: string;
    limit: number;
  }): Promise<{ rows: EventWireRow[]; hasMore: boolean }>;
}

export interface VersionsModule {
  /** Every distinct versionId declared by the batch must belong to the
   *  document (issue #78 security requirement 5). Returns the ids that do
   *  NOT — a non-empty result rejects the whole batch as bad_request. */
  findForeignIds(params: { documentId: string; versionIds: string[] }): Promise<string[]>;
}

export type DocumentRow = typeof documents.$inferSelect;

export interface DocumentsModule {
  /** The document row, deleted or not; null when no row has the id. */
  findById(params: { documentId: string }): Promise<DocumentRow | null>;
}

// The row an event read or write returns. `payload` is selected as plain SQL
// so it keeps the value the driver parsed: the jsonb column's own decoder
// would parse a payload that is a JSON string a second time (the string
// "123" would come back as the number 123).
const EVENT_COLUMNS = {
  id: events.id,
  documentId: events.documentId,
  versionId: events.versionId,
  authorId: events.authorId,
  audience: events.audience,
  namespace: events.namespace,
  type: events.type,
  payload: sql`${events.payload}`,
  createdAt: events.createdAt,
  via: events.via,
};

function viaDTO(p: Provenance | null): ProvenanceDTO | null {
  if (!p) return null;
  const { principal: _principal, ...dto } = p;
  return dto;
}

function rowToDTO(r: {
  id: number;
  documentId: string;
  versionId: string | null;
  authorId: string;
  audience: EventAudience;
  namespace: string;
  type: string;
  payload: unknown;
  createdAt: Date;
  via: Provenance | null;
}): EventWireRow {
  const dto: EventWireRow = {
    id: r.id,
    documentId: r.documentId,
    authorId: r.authorId,
    audience: r.audience,
    namespace: r.namespace,
    type: r.type,
    payload: r.payload,
    createdAt: r.createdAt.toISOString(),
    via: viaDTO(r.via),
  };
  // Emitted only when the writer declared it (matches the wire contract's
  // optional field — consumers key on id, never on this).
  if (r.versionId !== null) dto.versionId = r.versionId;
  return dto;
}

/** Inserts events one statement at a time, in array order, on the given
 *  transaction. Package-private: the batch insert and the record writer use
 *  it. */
export async function insertEventRows(
  tx: Tx,
  { documentId, author, batch }: { documentId: string; author: EventAuthor; batch: EventToInsert[] },
): Promise<EventWireRow[]> {
  const viaJson = JSON.stringify(author.via);
  const rows: EventWireRow[] = [];
  for (const ev of batch) {
    const [row] = await tx
      .insert(events)
      .values({
        documentId,
        versionId: ev.versionId,
        authorId: author.id,
        audience: ev.audience,
        namespace: ev.namespace,
        type: ev.type,
        // Bound as the serialized text and cast, so the stored value is that
        // text as PostgreSQL reads it, never serialized a second time.
        payload: sql`${ev.payloadJson}::jsonb`,
        via: sql`${viaJson}::jsonb`,
      })
      .returning(EVENT_COLUMNS);
    rows.push(rowToDTO(row));
  }
  return rows;
}

export function createEventsModule({ db, onCommittedEvents }: DatabaseInternals): EventsModule {
  return {
    async insertBatch({ documentId, author, events: batch }) {
      const rows = await db.transaction((tx) => insertEventRows(tx, { documentId, author, batch }));
      // After commit — the rows are visible, so a listener that re-reads sees
      // at least what it is being pushed (at-least-once, duplicates legal).
      onCommittedEvents(documentId, rows);
      return rows;
    },

    async listPage({ documentId, identity, filters, afterId, versionId, limit }) {
      const conditions = [eq(events.documentId, documentId)];
      if (afterId !== null) conditions.push(gt(events.id, afterId));
      if (versionId !== undefined) conditions.push(eq(events.versionId, versionId));
      if (filters.namespace !== undefined) {
        if (filters.namespace.endsWith('/*')) {
          // Subtree form. The namespace regex admits only [a-z0-9-/], so the
          // prefix can never contain LIKE metacharacters — no escaping needed.
          const prefix = filters.namespace.slice(0, -2);
          conditions.push(sql`(${events.namespace} = ${prefix} OR ${events.namespace} LIKE ${`${prefix}/%`})`);
        } else {
          conditions.push(eq(events.namespace, filters.namespace));
        }
      } else {
        conditions.push(
          sql`NOT (${events.namespace} = ${PRIMER_EVENT_NAMESPACE} OR ${events.namespace} LIKE ${`${PRIMER_EVENT_NAMESPACE}/%`})`,
        );
      }
      if (filters.type !== undefined) conditions.push(eq(events.type, filters.type));

      // Audience scope: exactly the rows this identity may read (issue #78
      // security requirement 4). Mirrors identityMayReadEvent in the API.
      const tierReadable = identity.isOwner || identity.isCollaborator;
      conditions.push(sql`(
        (${events.audience} = 'author' AND (${events.authorId} = ${identity.userId} OR ${identity.isOwner}))
        OR (${events.audience} IN ('collaborators', 'artifact') AND ${tierReadable})
      )`);

      // Fetch one extra row to learn whether another page exists.
      const rows = await db
        .select(EVENT_COLUMNS)
        .from(events)
        .where(and(...conditions))
        .orderBy(asc(events.id))
        .limit(limit + 1);

      return { rows: rows.slice(0, limit).map(rowToDTO), hasMore: rows.length > limit };
    },
  };
}

export function createVersionsModule({ db }: DatabaseInternals): VersionsModule {
  return {
    async findForeignIds({ documentId, versionIds }) {
      const distinct = [...new Set(versionIds)];
      if (distinct.length === 0) return [];
      const rows = await db
        .select({ id: versions.id })
        .from(versions)
        .where(and(eq(versions.documentId, documentId), inArray(versions.id, distinct)));
      const found = new Set(rows.map((r) => r.id));
      return distinct.filter((id) => !found.has(id));
    },
  };
}

export function createDocumentsModule({ db }: DatabaseInternals): DocumentsModule {
  return {
    async findById({ documentId }) {
      const [row] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);
      return row ?? null;
    },
  };
}
