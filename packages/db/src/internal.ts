import type { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';

import type { Database } from './create.ts';
import type { EventWireRow } from './events.ts';
import type * as schema from './schema.ts';

/** What a Database holds behind its public surface. The testing entry reads
 *  the connection from here, so the connection never appears on the type. */
export interface DatabaseInternals {
  sql: postgres.Sql;
  db: ReturnType<typeof drizzle<typeof schema>>;
  onCommittedEvents: (documentId: string, rows: EventWireRow[]) => void;
}

const internals = new WeakMap<Database, DatabaseInternals>();

export function registerInternals({
  database,
  value,
}: {
  database: Database;
  value: DatabaseInternals;
}): void {
  internals.set(database, value);
}

export function internalsOf(database: Database): DatabaseInternals {
  const value = internals.get(database);
  if (!value) {
    throw new Error('Not a Database created by createDatabase');
  }
  return value;
}
