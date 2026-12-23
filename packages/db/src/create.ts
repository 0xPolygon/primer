import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import type { AdminStatsModule } from './adminStats.ts';
import type { ApiTokensModule } from './apiTokens.ts';
import type { CollaboratorsModule } from './collaborators.ts';
import type { CommentsModule } from './comments.ts';
import type { DocumentsModule } from './documents.ts';
import type { EventRow, EventsModule } from './events.ts';
import type { ExternalSharesModule } from './externalShares.ts';
import type { FoldersModule } from './folders.ts';
import type { DatabaseInternals } from './internal.ts';
import type { LibraryModule } from './library.ts';
import type { OAuthModule } from './oauth/index.ts';
import type { ProvisioningModule } from './provisioning.ts';
import type { PurgeModule } from './purge.ts';
import type { SessionsModule } from './sessions.ts';
import type { ThreadsModule } from './threads.ts';
import type { UsersModule } from './users.ts';
import type { VersionsModule } from './versions.ts';

import { createAdminStatsModule } from './adminStats.ts';
import { createApiTokensModule } from './apiTokens.ts';
import { createCollaboratorsModule } from './collaborators.ts';
import { createCommentsModule } from './comments.ts';
import { createDocumentsModule } from './documents.ts';
import { createEventsModule } from './events.ts';
import { createExternalSharesModule } from './externalShares.ts';
import { createFoldersModule } from './folders.ts';
import { registerInternals } from './internal.ts';
import { createLibraryModule } from './library.ts';
import { createOAuthModule } from './oauth/index.ts';
import { createProvisioningModule } from './provisioning.ts';
import { createPurgeModule } from './purge.ts';
import * as schema from './schema.ts';
import { createSessionsModule } from './sessions.ts';
import { createThreadsModule } from './threads.ts';
import { createUsersModule } from './users.ts';
import { createVersionsModule } from './versions.ts';

export interface Database {
  documents: DocumentsModule;
  versions: VersionsModule;
  collaborators: CollaboratorsModule;
  folders: FoldersModule;
  externalShares: ExternalSharesModule;
  library: LibraryModule;
  threads: ThreadsModule;
  comments: CommentsModule;
  events: EventsModule;
  users: UsersModule;
  sessions: SessionsModule;
  apiTokens: ApiTokensModule;
  oauth: OAuthModule;
  provisioning: ProvisioningModule;
  purge: PurgeModule;
  adminStats: AdminStatsModule;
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
    collaborators: createCollaboratorsModule(internals),
    folders: createFoldersModule(internals),
    externalShares: createExternalSharesModule(internals),
    library: createLibraryModule(internals),
    threads: createThreadsModule(internals),
    comments: createCommentsModule(internals),
    events: createEventsModule(internals),
    users: createUsersModule(internals),
    sessions: createSessionsModule(internals),
    apiTokens: createApiTokensModule(internals),
    oauth: createOAuthModule(internals),
    provisioning: createProvisioningModule(internals),
    purge: createPurgeModule(internals),
    adminStats: createAdminStatsModule(internals),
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
