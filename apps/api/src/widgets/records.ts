import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import type { WidgetError } from './parse.ts';
import { MAX_ROWS, type WidgetRow } from './render.ts';

/**
 * A collection's records as widget rows, in record id order: each record's
 * data with `id` = its record id, so a mark's `data-row` names the record.
 */
export async function collectionRows(documentId: string, collection: string): Promise<WidgetRow[] | { errors: WidgetError[] }> {
  const records = (await db.execute(sql`
    SELECT record_id AS "recordId", data FROM doc_records
     WHERE document_id = ${documentId} AND collection = ${collection}
     ORDER BY record_id
     LIMIT ${MAX_ROWS + 1}
  `)) as unknown as { recordId: string; data: unknown }[];
  if (records.length > MAX_ROWS) {
    return { errors: [{ line: 0, message: `Collection "${collection}" has more than ${MAX_ROWS} records.`, fix: 'Aggregate into a smaller collection for the chart.' }] };
  }
  return records.map((r) => ({ ...(typeof r.data === 'object' && r.data !== null && !Array.isArray(r.data) ? r.data : { value: r.data }), id: r.recordId }));
}
