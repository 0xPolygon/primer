import { sql } from 'drizzle-orm';
import {
  pgTable,
  text,
  uuid,
  timestamp,
  integer,
  jsonb,
  bigint,
  bigserial,
  uniqueIndex,
  primaryKey,
  index,
  boolean,
} from 'drizzle-orm/pg-core';
import type { AnchorData, DocumentFormat, DocumentMode, Provenance } from '@polygonlabs/primer-api-types';

// Write provenance (lib/provenance.ts). NULL = written before it was recorded.
const via = (name: string) => jsonb(name).$type<Provenance>();

export const users = pgTable('users', {
  id: text('id').primaryKey(),                                       // Okta sub (Phase 2) or "mock-user-1" (Phase 1)
  email: text('email').notNull(),
  displayName: text('display_name').notNull(),
  slackUserId: text('slack_user_id'),                                // nullable; populated in Phase 2
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const documents = pgTable('documents', {
  id: uuid('id').primaryKey(),
  title: text('title').notNull(),
  description: text('description'),
  uploaderId: text('uploader_id').notNull().references(() => users.id),
  visibility: text('visibility', { enum: ['org', 'private'] }).notNull().default('org'),
  // Fixed at creation. Documents that predate the column are immutable; new
  // documents are created live unless the caller asks for immutable.
  mode: text('mode').$type<DocumentMode>().notNull().default('immutable'),
  // What a document was created from, fixed at creation: a live `html`
  // document is a page whose text people edit in place (page/). Null on
  // documents that predate the column (all immutable).
  format: text('format').$type<DocumentFormat>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdVia: via('created_via'),
  updatedVia: via('updated_via'),
  deletedVia: via('deleted_via'),
});

// The text of a live document, kept for search. The document itself lives in
// y/hub; this row is rebuilt from it after agent edits and by the live index
// job (jobs/liveIndex.ts), which follows y/hub's updated-documents feed.
export const documentSearchText = pgTable('document_search_text', {
  documentId: uuid('document_id')
    .primaryKey()
    .references(() => documents.id, { onDelete: 'cascade' }),
  body: text('body').notNull(),
  indexedAt: timestamp('indexed_at', { withTimezone: true }).notNull().defaultNow(),
});

// One row: how far the live index job has read y/hub's updated-documents feed
// (y/hub's stream clock, unix ms).
export const liveIndexCursor = pgTable('live_index_cursor', {
  id: integer('id').primaryKey().default(1),
  cursor: bigint('cursor', { mode: 'number' }).notNull(),
});

export const versions = pgTable(
  'versions',
  {
    id: uuid('id').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    storageKey: text('storage_key').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    versionNote: text('version_note'),
    // The uploaded bytes, kept verbatim (`v1/<versionId>.orig`). Null for
    // versions published before originals were kept.
    originalKey: text('original_key'),
    sourceFormat: text('source_format', { enum: ['html', 'markdown', 'text'] }),
    // A live document's frozen export (live/freeze.ts), made for sharing.
    // Never a live HTML page's base: that is its latest other version.
    liveExport: boolean('live_export').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdVia: via('created_via'),
  },
  (t) => ({
    uniqDocVersion: uniqueIndex('versions_doc_version_unique').on(
      t.documentId,
      t.versionNumber
    ),
  })
);

// A thread belongs to its document. `versionId` and `anchor` record where it
// was started (the originating version and the selection made there); where it
// sits on each version is in `thread_placements`.
export const threads = pgTable('threads', {
  id: uuid('id').primaryKey(),
  documentId: uuid('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  versionId: uuid('version_id')
    .notNull()
    .references(() => versions.id, { onDelete: 'cascade' }),
  anchor: jsonb('anchor').$type<AnchorData>().notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolvedBy: text('resolved_by').references(() => users.id),
  resolvedVia: via('resolved_via'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Where a thread shows on a version. The originating version gets a row when
// the thread is created; publishing a version adds a row for every open thread
// (lib/threadCarry.ts). `anchor` is null when the quoted text could not be
// found on that version ("context changed"): the thread still shows there, in
// the sidebar, without a highlight.
export const threadPlacements = pgTable(
  'thread_placements',
  {
    threadId: uuid('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id')
      .notNull()
      .references(() => versions.id, { onDelete: 'cascade' }),
    anchor: jsonb('anchor').$type<AnchorData>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.threadId, t.versionId] }),
    byVersion: index('thread_placements_version_idx').on(t.versionId),
  }),
);

export const comments = pgTable(
  'comments',
  {
    id: uuid('id').primaryKey(),
    threadId: uuid('thread_id')
      .notNull()
      .references(() => threads.id, { onDelete: 'cascade' }),
    authorId: text('author_id').notNull().references(() => users.id),
    body: text('body').notNull(),
    mentions: text('mentions').array().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    via: via('via'),
    updatedVia: via('updated_via'),
  },
  (t) => ({
    byThreadAlive: index('comments_thread_id_alive_idx')
      .on(t.threadId)
      .where(sql`${t.deletedAt} IS NULL`),
  }),
);

// Structured document events (issue #78): an append-only, access-controlled
// stream of typed JSON payloads on a document — a machine channel PARALLEL to
// threads/comments (which stay human-only). The bright line: a column exists
// here iff the server enforces behavior on it (id → ordering, authorId →
// attribution, audience → read scope, namespace/type → validation and
// filtering); `payload` is opaque and Primer never interprets it. Rows are
// immutable in v1 (no update/delete API) and retained forever — the stream is
// the durable record.
export const events = pgTable(
  'events',
  {
    // The ordering key: a positive integer (bigserial), deliberately NOT a
    // uuid — list and stream deliver ascending id, and consumers dedupe by
    // it. Ids follow commit order; see lib/events.ts (EVENT_ORDER_LOCK_KEY).
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    // Optional write-time provenance: the version that was the entry point
    // when the row was written. The stream itself is document-scoped —
    // consumer state deliberately spans versions.
    versionId: uuid('version_id').references(() => versions.id, { onDelete: 'set null' }),
    authorId: text('author_id').notNull().references(() => users.id),
    // Per-row read scope, REQUIRED on write (no default — a default would be
    // an implicit behavior; every writer is code that can state intent).
    audience: text('audience', { enum: ['author', 'collaborators', 'artifact'] }).notNull(),
    // Hierarchical namespace (`example`, `example/telemetry`) + a single type name
    // within it. Server-validated by shape only; meaning is consumer domain.
    namespace: text('namespace').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    // Display-only; carries no ordering guarantee (it can collide).
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    via: via('via'),
  },
  (t) => ({
    // Serves every list/stream read: WHERE document_id = ? AND id > ?
    // ORDER BY id ASC. (The issue sketch says "doc+created"; the ordering
    // section pins id as the ordering key, so the index follows the reads.)
    byDocId: index('events_doc_id_idx').on(t.documentId, t.id),
  }),
);

export const documentViews = pgTable(
  'document_views',
  {
    userId: text('user_id').notNull().references(() => users.id),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    viewedAt: timestamp('viewed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.documentId] }),
  })
);

export const documentCollaborators = pgTable(
  'document_collaborators',
  {
    id: uuid('id').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['commenter', 'responder', 'editor'] }).notNull(),
    grantedBy: text('granted_by').notNull().references(() => users.id),
    grantedVia: via('granted_via'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uniqDocUser: uniqueIndex('document_collaborators_doc_user_unique').on(
      t.documentId,
      t.userId,
    ),
    byUser: index('document_collaborators_user_id_idx').on(t.userId),
  }),
);

/**
 * Which live documents each credential has opened a socket on, so logout and
 * token revocation can have y/hub recheck exactly those documents (y/hub
 * rechecks per document, not per user). Written when y/hub asks Primer about
 * a socket; a row only ever causes one extra recheck, so it is never pruned
 * except by cascade. `credential_hash` is the bearer token's sha-256, or ''
 * for cookie and proxy sessions.
 */
export const liveConnections = pgTable(
  'live_connections',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    credentialHash: text('credential_hash').notNull().default(''),
    // The OAuth grant the credential belongs to: revoking it closes the socket.
    // No foreign key: the row must outlive the grant's deletion, which is
    // what finds the socket (auth/revocation.ts).
    grantId: uuid('grant_id'),
    // Set when the row is an authorization (an agent's key or grant) rather
    // than a person's own browser: how presence names it. Null for sessions.
    via: via('via'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.documentId, t.credentialHash] }),
    byCredential: index('live_connections_credential_idx').on(t.credentialHash),
    byGrant: index('live_connections_grant_idx').on(t.grantId),
    byDocument: index('live_connections_document_idx').on(t.documentId),
  }),
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    userAgent: text('user_agent'),
  },
  (t) => ({
    byUser: index('sessions_user_id_idx').on(t.userId),
    byExpiry: index('sessions_expires_at_idx').on(t.expiresAt),
  })
);

export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),                  // e.g. "device: my-laptop" or a manual label
    tokenHash: text('token_hash').notNull(),       // sha-256 hex of the full secret
    tokenPrefix: text('token_prefix').notNull(),   // first 8 chars of the random part, for display
    scopes: text('scopes').array(),                // ApiTokenScope[]; null only from a pre-0015 replica (normalizeStoredScopes)
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),   // nullable = no expiry
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => ({
    byHash: uniqueIndex('api_tokens_token_hash_unique').on(t.tokenHash),
    byUser: index('api_tokens_user_id_idx').on(t.userId),
  }),
);

export const deviceAuthorizations = pgTable(
  'device_authorizations',
  {
    id: uuid('id').primaryKey(),
    deviceCodeHash: text('device_code_hash').notNull(),  // sha-256 of the device_code secret
    userCode: text('user_code').notNull(),               // human-typable, e.g. "WDJB-MZHT"
    status: text('status').notNull().default('pending'), // 'pending' | 'approved' | 'denied' | 'consumed'
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }), // set on approval
    clientLabel: text('client_label'),                   // optional hint from the CLI (hostname); displayed as untrusted
    requesterIp: text('requester_ip'),                   // captured at /api/device/authorize; nullable when unknown
    // RFC 8628 device grant (/oauth/device_authorization); null on /api/device rows.
    clientId: text('client_id').references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    requestedScopes: text('requested_scopes').array(),
    resourcePath: text('resource_path'),
    grantId: uuid('grant_id').references(() => oauthGrants.id, { onDelete: 'cascade' }),
    label: text('label'),
    intervalSeconds: integer('interval_seconds').notNull().default(5),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byDeviceHash: uniqueIndex('device_auth_device_code_hash_unique').on(t.deviceCodeHash),
    byUserCode: uniqueIndex('device_auth_user_code_unique').on(t.userCode),
    byExpiry: index('device_auth_expires_at_idx').on(t.expiresAt),
  }),
);

export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: uuid('id').primaryKey(),
    clientId: text('client_id').notNull(),                               // public identifier
    clientName: text('client_name').notNull(),                            // from DCR metadata
    redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
    grantTypes: jsonb('grant_types').$type<string[]>().notNull(),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method').notNull().default('none'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byClientId: uniqueIndex('oauth_clients_client_id_unique').on(t.clientId),
  }),
);

// An OAuth grant: one per (user, client). Codes, tokens and device
// authorizations point at it; deleting it revokes them all (auth/oauth/grants.ts).
// The SQL name predates grants and is kept so old replicas keep working.
export const oauthGrants = pgTable(
  'oauth_consents',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull().references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<string[]>().notNull(),           // fine scopes (the grant's ceiling)
    label: text('label').notNull().default(''),                    // '' = show the client name
    resourcePath: text('resource_path').notNull().default('/mcp'), // '/' or '/mcp'
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byUserClient: uniqueIndex('oauth_consents_user_client_unique').on(t.userId, t.clientId),
  }),
);

export const oauthAuthorizationCodes = pgTable(
  'oauth_authorization_codes',
  {
    id: uuid('id').primaryKey(),
    codeHash: text('code_hash').notNull(),                                 // sha256 hex
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull().references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    codeChallengeMethod: text('code_challenge_method').notNull(),          // 'S256'
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    grantId: uuid('grant_id').references(() => oauthGrants.id, { onDelete: 'cascade' }),
    resourcePath: text('resource_path'),                                   // null = '/mcp'
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byCodeHash: uniqueIndex('oauth_auth_codes_hash_unique').on(t.codeHash),
    byExpiry: index('oauth_auth_codes_expires_at_idx').on(t.expiresAt),
  }),
);

export const oauthAccessTokens = pgTable(
  'oauth_access_tokens',
  {
    id: uuid('id').primaryKey(),
    tokenHash: text('token_hash').notNull(),                               // sha256 hex
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull().references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    grantId: uuid('grant_id').references(() => oauthGrants.id, { onDelete: 'cascade' }),
    resourcePath: text('resource_path'),                                   // null = '/mcp'
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byTokenHash: uniqueIndex('oauth_access_tokens_hash_unique').on(t.tokenHash),
    byExpiry: index('oauth_access_tokens_expires_at_idx').on(t.expiresAt),
  }),
);

export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: uuid('id').primaryKey(),
    familyId: uuid('family_id').notNull(),                                 // rotation-chain grouping
    tokenHash: text('token_hash').notNull(),                               // sha256 hex
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull().references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    grantId: uuid('grant_id').references(() => oauthGrants.id, { onDelete: 'cascade' }),
    resourcePath: text('resource_path'),                                   // null = '/mcp'
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byTokenHash: uniqueIndex('oauth_refresh_tokens_hash_unique').on(t.tokenHash),
    byFamily: index('oauth_refresh_tokens_family_idx').on(t.familyId),
  }),
);

// A pending consent (auth-code or device): single-use, bound to the browser
// session that saw the page, and fixing client, requested scopes and resource.
export const oauthConsentRequests = pgTable('oauth_consent_requests', {
  id: uuid('id').primaryKey(),
  csrfHash: text('csrf_hash').notNull().unique(),
  sessionId: text('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  clientId: text('client_id').notNull().references(() => oauthClients.clientId, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri'),
  codeChallenge: text('code_challenge'),
  state: text('state'),
  requested: text('requested').array().notNull(),
  resourcePath: text('resource_path').notNull().default('/mcp'),
  deviceAuthorizationId: uuid('device_authorization_id').references(() => deviceAuthorizations.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Fixed-window counters shared by every replica (lib/dbRateLimit.ts).
export const rateLimitBuckets = pgTable('rate_limit_buckets', {
  key: text('key').primaryKey(),
  count: integer('count').notNull(),
  resetAt: timestamp('reset_at', { withTimezone: true }).notNull(),
});

export const folders = pgTable(
  'folders',
  {
    id: uuid('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uniqUserName: uniqueIndex('folders_user_name_lower_unique').on(t.userId, sql`lower(${t.name})`),
    byUser: index('folders_user_id_idx').on(t.userId),
  }),
);

export const documentFolders = pgTable(
  'document_folders',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id')
      .notNull()
      .references(() => folders.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.documentId] }),
    byFolder: index('document_folders_folder_id_idx').on(t.folderId),
  }),
);

// ---------------------------------------------------------------------------
// External sharing plane. External viewers are NOT users: no rows in `users`,
// no Okta, no primer_sid sessions. Everything below joins back to documents
// so revocation/soft-delete kill access at request time.
// ---------------------------------------------------------------------------

export const externalShares = pgTable(
  'external_shares',
  {
    id: uuid('id').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    // High-entropy URL token (base64url of 32 random bytes) — deliberately
    // not the document UUID, so share URLs are non-enumerable and revocable
    // independently of the doc.
    shareToken: text('share_token').notNull(),
    // Nullable: nothing is externally visible until the first explicit publish.
    publishedVersionId: uuid('published_version_id').references(() => versions.id),
    createdBy: text('created_by').notNull().references(() => users.id),
    createdVia: via('created_via'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => ({
    byToken: uniqueIndex('external_shares_token_unique').on(t.shareToken),
    oneActivePerDoc: uniqueIndex('external_shares_doc_active_unique')
      .on(t.documentId)
      .where(sql`${t.revokedAt} IS NULL`),
  }),
);

export const externalRecipients = pgTable(
  'external_recipients',
  {
    id: uuid('id').primaryKey(),
    shareId: uuid('share_id')
      .notNull()
      .references(() => externalShares.id, { onDelete: 'cascade' }),
    email: text('email').notNull(), // stored lowercased
    addedBy: text('added_by').notNull().references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    firstViewedAt: timestamp('first_viewed_at', { withTimezone: true }),
  },
  (t) => ({
    uniqShareEmail: uniqueIndex('external_recipients_share_email_unique').on(t.shareId, t.email),
  }),
);

export const externalOtps = pgTable(
  'external_otps',
  {
    id: uuid('id').primaryKey(),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => externalRecipients.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(), // sha-256 hex of the 6-digit code
    attemptCount: integer('attempt_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => ({
    byRecipient: index('external_otps_recipient_idx').on(t.recipientId),
  }),
);

export const externalViewerSessions = pgTable(
  'external_viewer_sessions',
  {
    id: text('id').primaryKey(), // randomBytes(32).toString('hex')
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => externalRecipients.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    userAgent: text('user_agent'),
  },
  (t) => ({
    byRecipient: index('external_viewer_sessions_recipient_idx').on(t.recipientId),
    byExpiry: index('external_viewer_sessions_expires_at_idx').on(t.expiresAt),
  }),
);

export const externalViews = pgTable(
  'external_views',
  {
    id: uuid('id').primaryKey(),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => externalRecipients.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id')
      .notNull()
      .references(() => versions.id, { onDelete: 'cascade' }),
    viewedAt: timestamp('viewed_at', { withTimezone: true }).notNull().defaultNow(),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => ({
    byRecipient: index('external_views_recipient_idx').on(t.recipientId),
  }),
);

// Shared records of a live document: rows that data-table blocks and widgets
// bind to by collection. They live here, outside the Y.Doc, and are written
// through the API and MCP tools only.
export const docRecords = pgTable(
  'doc_records',
  {
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    collection: text('collection').notNull(),
    recordId: text('record_id').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull(),
    version: integer('version').notNull().default(1),
    updatedBy: text('updated_by')
      .notNull()
      .references(() => users.id),
    updatedVia: via('updated_via'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.documentId, t.collection, t.recordId] })],
);

// Agent-drawn SVG widgets. The draft is the work in progress; the last good
// publish stays live until a new draft publishes. The widget's block lives in
// the live document and holds this row's id and the publish hash.
export const widgets = pgTable(
  'widgets',
  {
    id: uuid('id').primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    blockId: text('block_id').notNull(),
    draftSource: text('draft_source'),
    draftRows: jsonb('draft_rows'),
    draftCollection: text('draft_collection'),
    draftErrors: jsonb('draft_errors'),
    publishedSource: text('published_source'),
    publishedSvgLight: text('published_svg_light'),
    publishedSvgDark: text('published_svg_dark'),
    publishedHash: text('published_hash'),
    rows: jsonb('rows'),
    collection: text('collection'),
    updatedBy: text('updated_by')
      .notNull()
      .references(() => users.id),
    updatedVia: via('updated_via'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('widgets_document_id_idx').on(t.documentId)],
);
