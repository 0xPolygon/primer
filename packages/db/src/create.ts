import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import type { EventAudience, EventRowDTO } from '@polygonlabs/primer-api-types';

import { registerInternals } from './internal.ts';
import * as schema from './schema.ts';

export interface Database {
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface CreateDatabaseParams {
  url: string;
  /** Called after a transaction that wrote events commits, with the rows it
   *  wrote; never on rollback. Required so no entry can forget to publish. */
  onCommittedEvents: (documentId: string, rows: Array<Omit<EventRowDTO, 'audience'> & { audience: EventAudience }>) => void;
}

export function createDatabase({ url, onCommittedEvents }: CreateDatabaseParams): Database {
  const sql = postgres(url, { max: 10 });
  const db = drizzle(sql, { schema });
  const database: Database = {
    async ping() {
      await sql`select 1`;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
  registerInternals({ database, value: { sql, db, onCommittedEvents } });
  return database;
}
