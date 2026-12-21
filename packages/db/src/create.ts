import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import type { ApiTokensModule } from './apiTokens.ts';
import type { DocumentsModule, EventRow, EventsModule, VersionsModule } from './events.ts';
import type { DatabaseInternals } from './internal.ts';
import type { OAuthModule } from './oauth/index.ts';
import type { SessionsModule } from './sessions.ts';
import type { UsersModule } from './users.ts';

import { createApiTokensModule } from './apiTokens.ts';
import { createDocumentsModule, createEventsModule, createVersionsModule } from './events.ts';
import { registerInternals } from './internal.ts';
import { createOAuthModule } from './oauth/index.ts';
import * as schema from './schema.ts';
import { createSessionsModule } from './sessions.ts';
import { createUsersModule } from './users.ts';

export interface Database {
  documents: DocumentsModule;
  versions: VersionsModule;
  events: EventsModule;
  users: UsersModule;
  sessions: SessionsModule;
  apiTokens: ApiTokensModule;
  oauth: OAuthModule;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface CreateDatabaseParams {
  url: string;
  /** Called after a transaction that wrote events commits, with the rows it
   *  wrote; never on rollback. Required so no entry can forget to publish. */
  onCommittedEvents: (documentId: string, rows: EventRow[]) => void;
}

export function createDatabase({ url, onCommittedEvents }: CreateDatabaseParams): Database {
  const sql = postgres(url, { max: 10 });
  const db = drizzle(sql, { schema });
  const internals: DatabaseInternals = { sql, db, onCommittedEvents };
  const database: Database = {
    documents: createDocumentsModule(internals),
    versions: createVersionsModule(internals),
    events: createEventsModule(internals),
    users: createUsersModule(internals),
    sessions: createSessionsModule(internals),
    apiTokens: createApiTokensModule(internals),
    oauth: createOAuthModule(internals),
    async ping() {
      await sql`select 1`;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
  registerInternals({ database, value: internals });
  return database;
}
