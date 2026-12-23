import type { Database } from '../create.ts';

import { internalsOf } from '../internal.ts';

export {
  deleteApiTokens,
  deleteDocumentTree,
  deleteOAuthAccessTokens,
  deleteOAuthAuthorizationCodes,
  deleteOAuthClients,
  deleteOAuthGrants,
  deleteOAuthRefreshTokens,
  deleteSessions,
  deleteUsers,
  deleteUsersByIdPrefix,
} from './delete.ts';
export {
  readApiTokens,
  readCollaborators,
  readComments,
  readDocumentFolders,
  readDocumentViews,
  readDocuments,
  readEvents,
  readExternalOtps,
  readExternalViews,
  readOAuthAccessTokens,
  readOAuthAuthorizationCodes,
  readOAuthConsentRequests,
  readOAuthGrants,
  readOAuthRefreshTokens,
  readSessions,
  readThreads,
  readUsers,
  readVersions,
} from './read.ts';
export {
  seedApiTokenRow,
  seedApiTokenRows,
  seedCollaboratorRow,
  seedCollaboratorRows,
  seedCommentRow,
  seedCommentRows,
  seedDocumentRow,
  seedDocumentRows,
  seedDocumentViewRow,
  seedDocumentViewRows,
  seedExternalRecipientRow,
  seedExternalRecipientRows,
  seedExternalShareRow,
  seedExternalShareRows,
  seedExternalViewRow,
  seedExternalViewRows,
  seedOAuthAccessTokenRow,
  seedOAuthAccessTokenRows,
  seedOAuthAuthorizationCodeRow,
  seedOAuthAuthorizationCodeRows,
  seedOAuthClientIfMissing,
  seedOAuthClientRow,
  seedOAuthClientRows,
  seedOAuthConsentRequestRow,
  seedOAuthConsentRequestRows,
  seedOAuthGrantRow,
  seedOAuthGrantRows,
  seedOAuthRefreshTokenRow,
  seedOAuthRefreshTokenRows,
  seedSessionRow,
  seedSessionRows,
  seedThreadRow,
  seedThreadRows,
  seedUserRow,
  seedUserRows,
  seedVersionRow,
  seedVersionRows,
} from './seed.ts';
export {
  setCommentCreatedAt,
  setCommentDeletedAt,
  setDocumentCreatedAt,
  setDocumentDeletedAt,
  setDocumentVisibility,
  setExternalOtpExpiresAt,
  setOAuthGrantLabel,
  setRecipientTimes,
  setSessionExpiresAt,
  setShareRevokedAt,
  setThreadResolved,
  setUserProfile,
  setUserServiceAccount,
  setViewerSessionExpiresAt,
} from './set.ts';
export { upgradeCredentials } from './upgrade.ts';
export type { LegacyCredentials, LegacyUploader, UpgradedCredentials, UpgradedDatabase } from './upgrade.ts';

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
