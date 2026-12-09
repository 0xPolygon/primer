import type { AuthUser } from '../app.ts';
import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { logger } from '../logger.ts';
import { liveDocAccess } from '../live/access.ts';
import type { HubAttribution } from '../live/hub-client.ts';
import { signalRecordsChanged } from '../live/mapPatch.ts';
import type { Failure, Outcome } from '../live/service.ts';
import { refreshBoundWidgets } from '../widgets/bound.ts';

// Shared records of a live document: rows that data-table blocks and widgets
// bind to by collection. They live in Postgres, outside the Y.Doc. Every write
// runs under one per-document lock, so the caps hold under concurrency, and
// afterwards signals the document (the `recordsRev` map) so connected clients
// refetch and bound charts redraw.

export const RECORD_COLLECTION_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
export const RECORD_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_RECORDS_PER_DOCUMENT = 5000;
export const MAX_RECORDS_BATCH = 200;
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 500;

// pg_advisory_xact_lock(key1, key2): key2 is hashtext(document id).
const RECORDS_LOCK_KEY = 7_201_950;

export type RecordOp =
  | { verb: 'set'; collection: string; recordId: string; data: Record<string, unknown>; expectVersion?: number }
  | { verb: 'update'; collection: string; recordId: string; data: Record<string, unknown>; expectVersion?: number }
  | { verb: 'delete'; collection: string; recordId: string; expectVersion?: number };

export type RecordDTO = { collection: string; recordId: string; data: Record<string, unknown>; version: number; updatedAt: string };

type Caller = AuthUser;

const bad = (message: string, fix: string): Failure => ({ ok: false, code: 'bad_request', message, fix });

class Refused extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A data key at any depth is a plain name. */
function badKey(value: unknown): string | null {
  if (Array.isArray(value)) return value.map(badKey).find((m) => m !== null) ?? null;
  if (!isObject(value)) return null;
  for (const [key, inner] of Object.entries(value)) {
    if (!RECORD_KEY_RE.test(key)) return `data keys must be 1-64 characters of letters, digits and . _ - (got "${key.slice(0, 30)}")`;
    const nested = badKey(inner);
    if (nested) return nested;
  }
  return null;
}

function checkOp(op: unknown, index: number): RecordOp {
  const at = `op ${index}: `;
  if (!isObject(op)) throw new Refused(bad(`${at}an op is an object`, 'Send { verb, collection, recordId, data }.'));
  if (op.verb !== 'set' && op.verb !== 'update' && op.verb !== 'delete') throw new Refused(bad(`${at}verb must be set, update or delete`, 'Use set, update or delete.'));
  if (typeof op.collection !== 'string' || !RECORD_COLLECTION_RE.test(op.collection)) {
    throw new Refused(bad(`${at}collection must be 1-128 characters of letters, digits and . _ : / - (starting with a letter or digit)`, 'Pick a plain collection name such as "tasks".'));
  }
  if (typeof op.recordId !== 'string' || !RECORD_ID_RE.test(op.recordId)) {
    throw new Refused(bad(`${at}recordId must be 1-128 characters of letters, digits and . _ : @ -`, 'Pick a stable id such as "row-1".'));
  }
  if (op.expectVersion !== undefined && (!Number.isInteger(op.expectVersion) || (op.expectVersion as number) < 0)) {
    throw new Refused(bad(`${at}expectVersion must be a non-negative integer (0 = the record must not exist yet)`, 'Pass the version you read, or leave it out.'));
  }
  if (op.verb !== 'delete') {
    if (!isObject(op.data)) throw new Refused(bad(`${at}data must be a JSON object`, 'Send the record as an object of fields.'));
    const json = JSON.stringify(op.data);
    if (Buffer.byteLength(json) > MAX_RECORD_BYTES) {
      throw new Refused(bad(`${at}a record is over ${MAX_RECORD_BYTES} bytes`, 'Keep each record under 64 KB.'));
    }
    const key = badKey(op.data);
    if (key) throw new Refused(bad(`${at}${key}`, 'Rename the key.'));
  }
  return op as RecordOp;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function writeInTx(tx: Tx, documentId: string, user: Caller, ops: RecordOp[]): Promise<{ changed: Set<string>; applied: number }> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${RECORDS_LOCK_KEY}, hashtext(${documentId}))`);
  const changed = new Set<string>();
  for (const [index, op] of ops.entries()) {
    const at = `op ${index}: `;
    const [row] = (await tx.execute(sql`
      SELECT data, version FROM doc_records
       WHERE document_id = ${documentId} AND collection = ${op.collection} AND record_id = ${op.recordId}
    `)) as unknown as { data: Record<string, unknown>; version: number }[];
    const current = row?.version ?? 0;
    if (op.expectVersion !== undefined && op.expectVersion !== current) {
      throw new Refused(bad(`${at}record ${op.recordId} is at version ${current}, not ${op.expectVersion}`, 'Read the record again, apply your change to its current data, and pass its new version.'));
    }
    if (op.verb === 'delete') {
      if (!row) continue;
      await tx.execute(sql`DELETE FROM doc_records WHERE document_id = ${documentId} AND collection = ${op.collection} AND record_id = ${op.recordId}`);
    } else {
      if (op.verb === 'update' && !row) throw new Refused(bad(`${at}record ${op.recordId} does not exist`, 'Use set to create it.'));
      const data = op.verb === 'update' ? { ...row!.data, ...op.data } : op.data;
      if (Buffer.byteLength(JSON.stringify(data)) > MAX_RECORD_BYTES) throw new Refused(bad(`${at}the merged record is over ${MAX_RECORD_BYTES} bytes`, 'Keep each record under 64 KB.'));
      await tx.execute(sql`
        INSERT INTO doc_records (document_id, collection, record_id, data, version, updated_by, updated_via, updated_at)
        VALUES (${documentId}, ${op.collection}, ${op.recordId}, ${JSON.stringify(data)}::jsonb, 1, ${user.id}, ${JSON.stringify(user.via)}::jsonb, now())
        ON CONFLICT (document_id, collection, record_id)
        DO UPDATE SET data = EXCLUDED.data, version = doc_records.version + 1, updated_by = EXCLUDED.updated_by,
                      updated_via = EXCLUDED.updated_via, updated_at = now()
      `);
    }
    changed.add(op.collection);
  }
  const [count] = (await tx.execute(sql`SELECT count(*)::int AS n FROM doc_records WHERE document_id = ${documentId}`)) as unknown as { n: number }[];
  if ((count?.n ?? 0) > MAX_RECORDS_PER_DOCUMENT) {
    throw new Refused(bad(`a document holds at most ${MAX_RECORDS_PER_DOCUMENT} records`, 'Delete records you no longer need.'));
  }
  return { changed, applied: ops.length };
}

/**
 * Applies a batch of record writes, all or nothing. `by` is who the change is
 * attributed to in the document's history (live/service.ts attributionFor). Returns the collections the batch touched.
 */
export async function writeRecords(
  documentId: string,
  user: Caller,
  ops: unknown,
  by: HubAttribution,
): Promise<Outcome<{ documentId: string; applied: number; collections: string[] }>> {
  const access = await liveDocAccess(documentId, user, true);
  if (!access.ok) return access;
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_RECORDS_BATCH) {
    return bad(`ops must be a list of 1-${MAX_RECORDS_BATCH} writes`, `Send between 1 and ${MAX_RECORDS_BATCH} ops.`);
  }
  let outcome: { changed: Set<string>; applied: number };
  try {
    const checked = ops.map(checkOp);
    outcome = await db.transaction((tx) => writeInTx(tx, documentId, user, checked));
  } catch (err) {
    if (err instanceof Refused) return err.failure;
    throw err;
  }
  const collections = [...outcome.changed];
  // Clients and bound charts follow the records; a failure here never undoes the write.
  try {
    await signalRecordsChanged(documentId, by, collections);
    await refreshBoundWidgets(documentId, collections, by);
  } catch (err) {
    logger.warn({ err, documentId }, 'records: change signal or chart refresh failed');
  }
  return { ok: true, value: { documentId, applied: outcome.applied, collections } };
}

/** Reads records of one collection (record id order, keyset pages), or, with no collection, the document's collections. */
export async function readRecords(
  documentId: string,
  user: Caller,
  opts: { collection?: string; limit?: number; after?: string },
): Promise<Outcome<{ documentId: string; collections?: { collection: string; count: number }[]; records?: RecordDTO[]; next: string | null }>> {
  const access = await liveDocAccess(documentId, user, false);
  if (!access.ok) return access;
  if (opts.collection === undefined) {
    const rows = (await db.execute(sql`
      SELECT collection, count(*)::int AS count FROM doc_records WHERE document_id = ${documentId} GROUP BY collection ORDER BY collection
    `)) as unknown as { collection: string; count: number }[];
    return { ok: true, value: { documentId, collections: rows, next: null } };
  }
  if (!RECORD_COLLECTION_RE.test(opts.collection)) return bad('collection is not a valid collection name', 'Use the name the data-table block shows.');
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
  const after = opts.after ?? '';
  const rows = (await db.execute(sql`
    SELECT collection, record_id AS "recordId", data, version, updated_at AS "updatedAt"
      FROM doc_records
     WHERE document_id = ${documentId} AND collection = ${opts.collection} AND record_id > ${after}
     ORDER BY record_id
     LIMIT ${limit + 1}
  `)) as unknown as (Omit<RecordDTO, 'updatedAt'> & { updatedAt: Date | string })[];
  const page = rows.slice(0, limit).map((r) => ({ ...r, updatedAt: new Date(r.updatedAt).toISOString() }));
  return { ok: true, value: { documentId, records: page, next: rows.length > limit ? page[page.length - 1]!.recordId : null } };
}
