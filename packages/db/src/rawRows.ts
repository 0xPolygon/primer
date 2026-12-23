import type { SQL } from 'drizzle-orm';

import { z } from 'zod';

import type { DatabaseInternals } from './internal.ts';

/**
 * Runs a statement the query builder cannot express and parses every row with
 * `row`, so the rows' type comes from a check that runs rather than from an
 * assertion: a statement whose columns drift from the schema fails here, not
 * in a caller. This is the one place in the package that calls execute.
 *
 * The driver hands raw timestamptz values over as the server's text, never as
 * a Date, and cannot bind a Date into a raw statement: a raw statement binds
 * timestamps as ISO strings and its schema parses the text it reads back.
 */
export async function rawRows<Row extends z.ZodType>({
  db,
  query,
  row,
}: {
  db: DatabaseInternals['db'];
  query: SQL;
  row: Row;
}): Promise<z.output<Row>[]> {
  const result = await db.execute(query);
  return z.array(row).parse(result);
}
