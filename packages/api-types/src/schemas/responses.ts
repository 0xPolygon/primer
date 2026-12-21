import { z } from 'zod';

// Response schemas: the bodies the `/api` routes send on success, which the
// web app and the MCP server parse. Each schema accepts every body the route
// sends today, so a field that is nullable or optional on the server is
// nullable or optional here too. The server does not parse its own responses;
// these exist for the clients. Unknown keys are stripped rather than refused,
// so a client keeps working when the server adds a field.
//
// Strings that carry timestamps are plain strings: the server writes ISO
// strings, but checking the format would only refuse a body the client reads
// today without complaint. Counts and sizes are plain numbers for the same
// reason.
//
// A field whose values can grow (a role, a visibility, a scope, an audience)
// is a plain string, and the one numeric case a plain number, so a client
// keeps working when the server adds a value. The exported lists
// (`ViewerRole`, `CollaboratorRole`, `API_TOKEN_SCOPES` and the rest) say
// what the values are today, and are what a client compares against before it
// branches. An anchor of a kind the client does not list parses too
// (`ThreadAnchor`'s catch-all member, `UnknownAnchor`), with its type and
// keys kept; narrow it with `knownAnchor` before reading shape fields.

// ───────────────────────────── Shared pieces ─────────────────────────────

/** Who wrote a row, and through which authorization. */
export const ProvenanceKind = z.enum(['session', 'api_key', 'oauth_grant', 'system']);

export type ProvenanceKind = z.infer<typeof ProvenanceKind>;

/** Provenance on the wire (`via`): the principal is the row's author or
 *  resolver, returned beside it. `null` where it is used means the row was
 *  written before provenance was recorded. */
export const ProvenanceDTO = z.object({
  /** One of `ProvenanceKind` today; a client must expect others. */
  kind: z.string(),
  /** api_tokens.id or the OAuth grant's id; null for sessions, system writes
   *  and OAuth tokens minted before grants existed. */
  authId: z.string().nullable(),
  /** The authorization's label at write time. */
  label: z.string().nullable(),
  /** The agent named by the `Primer-Agent` header, as asserted; display only. */
  agent: z.object({ id: z.string(), label: z.string() }).nullable()
});

export type ProvenanceDTO = z.infer<typeof ProvenanceDTO>;

/** `{ ok: true }`, the body of several deletes and updates. */
export const OkResponse = z.object({ ok: z.literal(true) });

export type OkResponse = z.infer<typeof OkResponse>;

// ───────────────────────────── Anchors ─────────────────────────────

/** Text-range anchor. New captures (v1.1+) emit `start`/`end` raw
 *  character offsets into the artifact's flattened text. Legacy captures
 *  (pre-v1.1) carry `prefix`/`suffix`/`containerPath` for text-pattern
 *  resolution. The write guard, `isTextRangeAnchor`, checks only the type,
 *  the selected text, and that one of those two shapes is whole; a stored
 *  anchor can therefore hold a field of the other shape with any value, and
 *  the server stores and returns the anchor as sent. A read is never stricter
 *  than the write, so those fields are `unknown` here and other keys are
 *  kept: narrow a field where it is used. */
export const TextRangeAnchor = z.looseObject({
  type: z.literal('text-range'),
  selectorText: z.string(),
  /** Inclusive raw cumulative character offset (position-based shape). */
  start: z.unknown().optional(),
  /** Exclusive raw cumulative character offset (position-based shape). */
  end: z.unknown().optional(),
  /** Legacy: text-context prefix. Present on pre-v1.1 anchors. */
  prefix: z.unknown().optional(),
  /** Legacy: text-context suffix. Present on pre-v1.1 anchors. */
  suffix: z.unknown().optional(),
  /** Legacy: CSS path to the nearest block ancestor. Present on pre-v1.1
   *  anchors. */
  containerPath: z.unknown().optional()
});

export type TextRangeAnchor = z.infer<typeof TextRangeAnchor>;

/** Element-path anchor. The write guard, `isElementPathAnchor`, checks the
 *  type, `path` and `innerHash` only; everything else is returned as sent, so
 *  it is `unknown` here and other keys are kept. */
export const ElementPathAnchor = z.looseObject({
  type: z.literal('element-path'),
  path: z.string(),
  innerHash: z.string(),
  /** Captured text content of the picked element when it was picked, for
   *  previews in the comment sidebar. Absent on rows created before the field
   *  existed; not checked on write. */
  innerText: z.unknown().optional()
});

export type ElementPathAnchor = z.infer<typeof ElementPathAnchor>;

export const AnchorData = z.discriminatedUnion('type', [TextRangeAnchor, ElementPathAnchor]);

export type AnchorData = z.infer<typeof AnchorData>;

/** An anchor of a kind this client does not list, as a newer server may
 *  return it: its type and every key are kept. The two known kinds are
 *  excluded, so a malformed known anchor is still refused rather than read
 *  as unknown. */
export const UnknownAnchor = z
  .looseObject({ type: z.string() })
  .refine((anchor) => anchor.type !== 'text-range' && anchor.type !== 'element-path');

export type UnknownAnchor = z.infer<typeof UnknownAnchor>;

/** A thread's anchor as a response carries it: a known kind, or one this
 *  client does not list. Writes, storage and the artifact protocol use the
 *  closed `AnchorData`. */
export const ThreadAnchor = z.union([TextRangeAnchor, ElementPathAnchor, UnknownAnchor]);

export type ThreadAnchor = z.infer<typeof ThreadAnchor>;

/** The anchor as a known kind, or null for a kind this client does not list. */
export function knownAnchor(anchor: ThreadAnchor): AnchorData | null {
  const known = AnchorData.safeParse(anchor);
  return known.success ? known.data : null;
}

// ───────────────────────────── Users ─────────────────────────────

export const UserDTO = z.object({
  id: z.string(),
  email: z.string(),
  displayName: z.string()
});

export type UserDTO = z.infer<typeof UserDTO>;

/** GET /api/me. The MCP server reads the same body as a `UserDTO`. */
export const MeResponse = UserDTO.extend({
  isAdmin: z.boolean(),
  /** users.is_service_account: a principal of which no single key or grant
   *  holds full access (D11). Absent from servers before the field existed. */
  isServiceAccount: z.boolean().optional()
});

export type MeResponse = z.infer<typeof MeResponse>;

export const MentionableUser = z.object({
  id: z.string(),
  displayName: z.string(),
  email: z.string()
});

export type MentionableUser = z.infer<typeof MentionableUser>;

/** GET /api/users/mentionable */
export const MentionableUsersResponse = z.object({ users: z.array(MentionableUser) });

export type MentionableUsersResponse = z.infer<typeof MentionableUsersResponse>;

export const UserSearchHit = z.object({
  id: z.string(),
  displayName: z.string(),
  email: z.string()
});

export type UserSearchHit = z.infer<typeof UserSearchHit>;

/** GET /api/users?q= */
export const UserSearchResponse = z.object({ users: z.array(UserSearchHit) });

export type UserSearchResponse = z.infer<typeof UserSearchResponse>;

/** GET /api/users/lookup?email= : the canonical server user id for an email. */
export const UserLookupResponse = z.object({ id: z.string() });

export type UserLookupResponse = z.infer<typeof UserLookupResponse>;

// ───────────────────────────── Documents and versions ─────────────────────────────

export const DocumentSummary = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  uploaderId: z.string(),
  uploaderDisplayName: z.string(),
  /** 'org' or 'private' today; a client must expect others. */
  visibility: z.string(),
  createdAt: z.string()
});

export type DocumentSummary = z.infer<typeof DocumentSummary>;

export const DocumentDetail = DocumentSummary.extend({
  externallyShared: z.boolean()
});

export type DocumentDetail = z.infer<typeof DocumentDetail>;

/** The requesting viewer's effective role on a document. Mirrors
 *  EffectiveRole in apps/api/src/lib/permissions.ts: 'stranger' is a
 *  non-collaborator (readable only when visibility is 'org').
 *
 *  The ladder is commenter < responder < editor < owner; each step adds one
 *  kind of power. A commenter reads and comments. A responder additionally
 *  writes structured document events (so the page can act in their name) but
 *  cannot publish versions, rename, or manage people. An editor can also
 *  rewrite the document; only the owner manages collaborators. */
export const ViewerRole = z.enum(['owner', 'editor', 'responder', 'commenter', 'stranger']);

export type ViewerRole = z.infer<typeof ViewerRole>;

export const VersionSummary = z.object({
  id: z.string(),
  versionNumber: z.number(),
  versionNote: z.string().nullable(),
  sizeBytes: z.number(),
  createdAt: z.string()
});

export type VersionSummary = z.infer<typeof VersionSummary>;

/** GET /api/documents/:docId */
export const DocumentDetailResponse = z.object({
  document: DocumentDetail,
  latestVersion: VersionSummary,
  /** One of `ViewerRole` today; a client must expect others. */
  myRole: z.string()
});

export type DocumentDetailResponse = z.infer<typeof DocumentDetailResponse>;

/**
 * PATCH /api/documents/:docId. The document as it now stands, except for a
 * credential that may only publish (no documents:read or documents:write):
 * it learns the outcome of its visibility change and nothing else.
 */
export const DocumentPatchResponse = z.union([
  DocumentSummary,
  z.object({ id: z.string(), visibility: z.string() })
]);

export type DocumentPatchResponse = z.infer<typeof DocumentPatchResponse>;

/** DELETE /api/documents/:docId: the document is in the trash from `deletedAt`. */
export const DeleteDocumentResponse = z.object({
  id: z.string(),
  deletedAt: z.string()
});

export type DeleteDocumentResponse = z.infer<typeof DeleteDocumentResponse>;

export const VersionSummaryDTO = z.object({
  id: z.string(),
  versionNumber: z.number(),
  versionNote: z.string().nullable(),
  sizeBytes: z.number(),
  createdAt: z.string()
});

export type VersionSummaryDTO = z.infer<typeof VersionSummaryDTO>;

/** GET /api/documents/:docId/versions, newest first. */
export const VersionsListResponse = z.object({ versions: z.array(VersionSummaryDTO) });

export type VersionsListResponse = z.infer<typeof VersionsListResponse>;

/** POST /api/documents/:docId/versions */
export const AddVersionResponse = z.object({
  versionId: z.string(),
  versionNumber: z.number(),
  url: z.string()
});

export type AddVersionResponse = z.infer<typeof AddVersionResponse>;

/** POST /api/upload */
export const UploadResponse = z.object({
  documentId: z.string(),
  versionId: z.string(),
  url: z.string()
});

export type UploadResponse = z.infer<typeof UploadResponse>;

/**
 * The body of an upload the route refuses. `error` is a string, not the
 * `UploadErrorCode` set: the route also answers `invalid_body` for a bad
 * visibility field. Refusals from outside the route (authentication, scope,
 * rate limits) carry no `message`; read those with `ApiErrorBody`.
 */
export const UploadErrorResponse = z.object({
  error: z.string(),
  message: z.string()
});

export type UploadErrorResponse = z.infer<typeof UploadErrorResponse>;

// ───────────────────────────── Library and folders ─────────────────────────────

export const FolderDTO = z.object({
  id: z.string(),
  name: z.string(),
  docCount: z.number()
});

export type FolderDTO = z.infer<typeof FolderDTO>;

export const LibraryDocument = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  uploaderId: z.string(),
  uploaderDisplayName: z.string(),
  /** 'org' or 'private' today; a client must expect others. */
  visibility: z.string(),
  /** 'mine', 'collaborator' or 'org' today; a client must expect others. */
  ownership: z.string(),
  threadCount: z.number(),
  activeThreadCount: z.number(),
  lastActivityAt: z.string(),
  createdAt: z.string(),
  folderId: z.string().nullable()
});

export type LibraryDocument = z.infer<typeof LibraryDocument>;

export const DeletedDocumentEntry = z.object({
  id: z.string(),
  title: z.string(),
  deletedAt: z.string(),
  daysRemaining: z.number()
});

export type DeletedDocumentEntry = z.infer<typeof DeletedDocumentEntry>;

/** GET /api/library */
export const LibraryResponse = z.object({
  folders: z.array(FolderDTO),
  documents: z.array(LibraryDocument),
  recentlyDeleted: z.array(DeletedDocumentEntry)
});

export type LibraryResponse = z.infer<typeof LibraryResponse>;

// ───────────────────────────── Threads and comments ─────────────────────────────

export const CommentDTO = z.object({
  id: z.string(),
  threadId: z.string(),
  authorId: z.string(),
  authorDisplayName: z.string(),
  /** Empty string for a tombstoned comment: the server never discloses the
   *  text of a deleted comment, even to its author. The row keeps it, so an
   *  in-window restore brings the original text back. */
  body: z.string(),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  mentions: z.array(z.string()),
  /** Absent from servers before provenance existed. */
  via: ProvenanceDTO.nullish()
});

export type CommentDTO = z.infer<typeof CommentDTO>;

export const ThreadDTO = z.object({
  id: z.string(),
  versionId: z.string(),
  anchor: ThreadAnchor,
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().nullable(),
  resolvedByDisplayName: z.string().nullable(),
  /** Absent from servers before provenance existed. */
  resolvedVia: ProvenanceDTO.nullish(),
  createdAt: z.string(),
  comments: z.array(CommentDTO)
});

export type ThreadDTO = z.infer<typeof ThreadDTO>;

/** GET /api/versions/:versionId/threads (200; a 304 has no body). */
export const ThreadsListResponse = z.object({
  threads: z.array(ThreadDTO),
  asOf: z.string()
});

export type ThreadsListResponse = z.infer<typeof ThreadsListResponse>;

/** POST /api/versions/:versionId/threads: the new thread, plus the id of its
 *  opening comment. */
export const CreateThreadResponse = ThreadDTO.extend({ commentId: z.string() });

export type CreateThreadResponse = z.infer<typeof CreateThreadResponse>;

/** POST /api/threads/:threadId/comments: the new comment and its thread. */
export const CreateCommentResponse = z.object({
  comment: CommentDTO,
  thread: ThreadDTO
});

export type CreateCommentResponse = z.infer<typeof CreateCommentResponse>;

// ───────────────────────────── Collaborators ─────────────────────────────

export const Collaborator = z.object({
  userId: z.string(),
  displayName: z.string(),
  /** One of `CollaboratorRole` today; a client must expect others. */
  role: z.string(),
  grantedBy: z.string(),
  createdAt: z.string()
});

export type Collaborator = z.infer<typeof Collaborator>;

/** GET /api/documents/:docId/collaborators */
export const CollaboratorsListResponse = z.object({ collaborators: z.array(Collaborator) });

export type CollaboratorsListResponse = z.infer<typeof CollaboratorsListResponse>;

// ───────────────────────────── Admin ─────────────────────────────

export const AdminStatsBucket = z.object({ total: z.number(), last7d: z.number() });

export type AdminStatsBucket = z.infer<typeof AdminStatsBucket>;

/** `date` is 'YYYY-MM-DD' (UTC). */
export const DailyPoint = z.object({ date: z.string(), value: z.number() });

export type DailyPoint = z.infer<typeof DailyPoint>;

export const DailyStackPoint = z.object({
  date: z.string(),
  documents: z.number(),
  versions: z.number(),
  comments: z.number()
});

export type DailyStackPoint = z.infer<typeof DailyStackPoint>;

export const ThreadFlowPoint = z.object({
  date: z.string(),
  opened: z.number(),
  resolved: z.number()
});

export type ThreadFlowPoint = z.infer<typeof ThreadFlowPoint>;

export const TopDocument = z.object({ title: z.string(), viewers: z.number() });

export type TopDocument = z.infer<typeof TopDocument>;

export const TopCommenter = z.object({ displayName: z.string(), comments: z.number() });

export type TopCommenter = z.infer<typeof TopCommenter>;

export const HistogramBucket = z.object({ bucket: z.string(), count: z.number() });

export type HistogramBucket = z.infer<typeof HistogramBucket>;

export const AdminAdoptionBlock = z.object({
  createdPerDay: z.array(DailyStackPoint),
  activeUsersPerDay: z.array(DailyPoint),
  cumulativeUsers: z.array(DailyPoint)
});

export type AdminAdoptionBlock = z.infer<typeof AdminAdoptionBlock>;

export const AdminEngagementBlock = z.object({
  topDocumentsByViewers: z.array(TopDocument),
  topCommenters: z.array(TopCommenter),
  viewersPerDocHistogram: z.array(HistogramBucket)
});

export type AdminEngagementBlock = z.infer<typeof AdminEngagementBlock>;

export const AdminOperationalBlock = z.object({
  storageBytesPerDay: z.array(DailyPoint),
  threadsOpenedVsResolved: z.array(ThreadFlowPoint),
  openThreadsAgingOver14d: z.object({
    count: z.number(),
    sparkline: z.array(DailyPoint)
  })
});

export type AdminOperationalBlock = z.infer<typeof AdminOperationalBlock>;

/** GET /api/admin/stats */
export const AdminStatsResponse = z.object({
  users: AdminStatsBucket,
  documents: AdminStatsBucket,
  versions: AdminStatsBucket,
  threads: AdminStatsBucket,
  comments: AdminStatsBucket,
  documentViews: AdminStatsBucket,
  /** 30 today; a client must expect another range. */
  rangeDays: z.number(),
  adoption: AdminAdoptionBlock,
  engagement: AdminEngagementBlock,
  operational: AdminOperationalBlock
});

export type AdminStatsResponse = z.infer<typeof AdminStatsResponse>;

// ───────────────────────────── Tokens and authorizations ─────────────────────────────

export const ApiTokenSummary = z.object({
  id: z.string(),
  name: z.string(),
  tokenPrefix: z.string(),
  /** Each one of `API_TOKEN_SCOPES` today; a client must expect others. */
  scopes: z.array(z.string()),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable()
});

export type ApiTokenSummary = z.infer<typeof ApiTokenSummary>;

/** GET /api/tokens */
export const ApiTokensListResponse = z.object({ tokens: z.array(ApiTokenSummary) });

export type ApiTokensListResponse = z.infer<typeof ApiTokensListResponse>;

/**
 * POST /api/tokens and POST /api/service-accounts/:accountId/tokens. `token`
 * is the plaintext secret and appears ONLY in this response; it is never
 * stored or returned again.
 */
export const CreateTokenResponse = z.object({
  token: z.string(),
  summary: ApiTokenSummary
});

export type CreateTokenResponse = z.infer<typeof CreateTokenResponse>;

/** One credential acting for the signed-in person: an API key or an OAuth
 *  grant. GET /api/authorizations lists both. */
export const AuthorizationSummary = z.object({
  /** One of `AuthorizationKind` today; a client must expect others. */
  kind: z.string(),
  id: z.string(),
  label: z.string(),
  /** Each one of `API_TOKEN_SCOPES` today; a client must expect others. */
  scopes: z.array(z.string()),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  /** OAuth grants: the registered client's (unverified) name. Absent for a
   *  hosted platform instance, which has callbackHost instead. */
  clientName: z.string().optional(),
  /** OAuth grants of a hosted platform instance: the host it sends access to. */
  callbackHost: z.string().optional(),
  /** API keys: the key's visible prefix (shown as `primer_pat_<prefix>…`). */
  tokenPrefix: z.string().optional()
});

export type AuthorizationSummary = z.infer<typeof AuthorizationSummary>;

/** GET /api/authorizations */
export const AuthorizationsListResponse = z.object({
  authorizations: z.array(AuthorizationSummary)
});

export type AuthorizationsListResponse = z.infer<typeof AuthorizationsListResponse>;

/**
 * A service account: a non-human identity, such as Claude or Glean, that
 * acts in Primer only through its API tokens. Actions made with its tokens
 * are attributed to the account, under `name`. Admin only.
 */
export const ServiceAccountSummary = z.object({
  /** Stable user id, `service-<slug>`; the slug comes from the name at creation. */
  id: z.string(),
  /** The label shown on everything the account does, e.g. "Glean". */
  name: z.string(),
  email: z.string(),
  createdAt: z.string(),
  /** The server's own answer to whether an admin may mint a key for this
   *  account. False for a principal that signs in through the identity
   *  provider: it makes its keys in its own session. Absent from servers
   *  before the field existed. */
  canMintKeys: z.boolean().optional(),
  /** Every token of the account, revoked ones included, newest first. */
  tokens: z.array(ApiTokenSummary)
});

export type ServiceAccountSummary = z.infer<typeof ServiceAccountSummary>;

/** GET /api/service-accounts */
export const ServiceAccountsListResponse = z.object({
  serviceAccounts: z.array(ServiceAccountSummary)
});

export type ServiceAccountsListResponse = z.infer<typeof ServiceAccountsListResponse>;

/** POST /api/service-accounts */
export const CreateServiceAccountResponse = z.object({
  serviceAccount: ServiceAccountSummary
});

export type CreateServiceAccountResponse = z.infer<typeof CreateServiceAccountResponse>;

// ───────────────────────────── External sharing ─────────────────────────────

export const ExternalRecipientDto = z.object({
  id: z.string(),
  email: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  firstViewedAt: z.string().nullable(),
  viewCount: z.number(),
  lastViewedAt: z.string().nullable()
});

export type ExternalRecipientDto = z.infer<typeof ExternalRecipientDto>;

export const ExternalShareDto = z.object({
  id: z.string(),
  shareToken: z.string(),
  publishedVersionId: z.string().nullable(),
  publishedVersionNumber: z.number().nullable(),
  createdAt: z.string()
});

export type ExternalShareDto = z.infer<typeof ExternalShareDto>;

/** GET /api/documents/:docId/external-share */
export const ExternalShareResponse = z.object({
  share: ExternalShareDto.nullable(),
  recipients: z.array(ExternalRecipientDto),
  /** False when the server has no working email transport (NoopNotifier in
   *  production): the sharer UI must warn that external sharing is unusable. */
  emailEnabled: z.boolean()
});

export type ExternalShareResponse = z.infer<typeof ExternalShareResponse>;

export const ExternalViewEventDto = z.object({
  id: z.string(),
  /** The recipient's email. */
  email: z.string(),
  /** The version that was viewed. */
  versionNumber: z.number(),
  viewedAt: z.string()
});

export type ExternalViewEventDto = z.infer<typeof ExternalViewEventDto>;

/** GET /api/documents/:docId/external-share/views: the newest views first,
 *  capped at 200, and the share's full view count. */
export const ExternalShareViewsResponse = z.object({
  views: z.array(ExternalViewEventDto),
  total: z.number()
});

export type ExternalShareViewsResponse = z.infer<typeof ExternalShareViewsResponse>;

/** POST /api/documents/:docId/external-share */
export const CreateExternalShareResponse = z.object({
  share: z.object({ id: z.string(), shareToken: z.string() })
});

export type CreateExternalShareResponse = z.infer<typeof CreateExternalShareResponse>;

/** POST /api/documents/:docId/external-share/recipients */
export const AddExternalRecipientResponse = z.object({
  recipient: z.object({ id: z.string(), email: z.string(), expiresAt: z.string() })
});

export type AddExternalRecipientResponse = z.infer<typeof AddExternalRecipientResponse>;

/**
 * GET /api/share/:shareToken/session. An invalid token and a valid one
 * without a verified viewer get the same answer, so the body reveals nothing
 * before verification.
 */
export const ShareSessionResponse = z.discriminatedUnion('authenticated', [
  z.object({ authenticated: z.literal(false) }),
  z.object({
    authenticated: z.literal(true),
    documentTitle: z.string(),
    published: z.boolean()
  })
]);

export type ShareSessionResponse = z.infer<typeof ShareSessionResponse>;

// ───────────────────────────── Document events ─────────────────────────────

/**
 * A stored event row, as the list, the write and the SSE stream send it.
 * `id` is the server-assigned ordering key, a positive integer (bigserial),
 * NOT a uuid. Ids are strictly increasing in insertion order within a batch,
 * but assignment order is not commit order across concurrent writers:
 * consumers dedupe by `id` and overlap re-read rather than treating any single
 * fetch as gap-free. `createdAt` is display-only and carries no ordering
 * guarantee. `versionId` is present only when the writer declared it.
 * `payload` is opaque, untrusted data: any JSON value.
 */
export const EventRowDTO = z.object({
  id: z.number(),
  documentId: z.string(),
  versionId: z.string().optional(),
  authorId: z.string(),
  /** Per-row read scope: one of `EventAudience` today; a client must expect
   *  others. */
  audience: z.string(),
  namespace: z.string(),
  type: z.string(),
  payload: z.unknown(),
  createdAt: z.string(),
  /** Absent from servers before provenance existed. */
  via: ProvenanceDTO.nullish()
});

export type EventRowDTO = z.infer<typeof EventRowDTO>;

/** POST /api/documents/:docId/events (201): the created rows, in insertion
 *  order, with their server-assigned ids and stored audiences. */
export const SendEventsResponse = z.object({ events: z.array(EventRowDTO) });

export type SendEventsResponse = z.infer<typeof SendEventsResponse>;

/** GET /api/documents/:docId/events: one token-paginated page of ascending-id
 *  rows. Follow `nextPageToken` to exhaustion; page overlaps are harmless
 *  because consumers dedupe by id. */
export const EventsListResponse = z.object({
  events: z.array(EventRowDTO),
  nextPageToken: z.string().nullable()
});

export type EventsListResponse = z.infer<typeof EventsListResponse>;

// ───────────────────────────── OAuth (the MCP server's sign-in) ─────────────────────────────

/**
 * GET /.well-known/oauth-authorization-server. Only the three fields the MCP
 * server's sign-in reads are required; the other fields the server sends are
 * stripped.
 */
export const OAuthServerMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string()
});

export type OAuthServerMetadata = z.infer<typeof OAuthServerMetadata>;

/**
 * POST /oauth/token, for both the authorization-code and refresh grants. The
 * required and optional fields follow RFC 6749 sections 5.1 and 6: a server
 * may omit the lifetime and the scope, and a refresh need not rotate the
 * refresh token. Primer's own server sends all five.
 */
export const OAuthTokenResponse = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional()
});

export type OAuthTokenResponse = z.infer<typeof OAuthTokenResponse>;

/**
 * An OAuth endpoint's refusal: `error` with an optional `error_description`
 * (RFC 6749 section 5.2). `message` is optional so that the same schema reads
 * a refusal from the server's shared middleware, which uses the `/api` shape.
 */
export const OAuthErrorBody = z.object({
  error: z.string(),
  error_description: z.string().optional(),
  message: z.string().optional()
});

export type OAuthErrorBody = z.infer<typeof OAuthErrorBody>;
