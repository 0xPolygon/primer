import type { Database } from '../create.ts';

import { internalsOf } from '../internal.ts';

/** Empties every table a test writes, keeping the seeded mock user. */
export async function truncateAll(database: Database): Promise<void> {
  const { sql } = internalsOf(database);
  // Wipe transactional tables between tests; keep the seeded mock user row.
  await sql`truncate table events, external_views, external_viewer_sessions, external_otps, external_recipients, external_shares, document_collaborators, document_views, comments, threads, versions, documents, document_folders, folders restart identity cascade`;
  // Wipe sessions and non-mock users so session tests start clean.
  await sql`truncate table sessions restart identity cascade`;
  await sql`truncate table oauth_consent_requests, oauth_consents, oauth_access_tokens, oauth_refresh_tokens, oauth_authorization_codes, api_tokens restart identity cascade`;
  await sql`delete from users where id != 'mock-user-1'`;
}
