/**
 * The single public home of Primer's REST API wire contract: every
 * request/response DTO shape used by apps/api's routes, the anchor shapes
 * stored in `threads.anchor` and returned by the threads endpoints, and the
 * two runtime validators used to check untrusted anchor payloads at the
 * edges of the system. Consumers: apps/api (routes, MCP tool bridge),
 * apps/mcp (comment formatting), and apps/web (transitively, via the
 * parent-side companion protocol module).
 */

import type { AnchorData, CollaboratorRole } from './schemas/index.js';

export {
  API_TOKEN_SCOPE_DESCRIPTIONS,
  API_TOKEN_SCOPES,
  bundleOf,
  canonicalScopes,
  CONSENT_SCOPE_DESCRIPTIONS,
  CONSENT_SCOPES,
  DEFAULT_CONSENT,
  describeScopes,
  expandBundles,
  expandConsent,
  FULL_ACCESS,
  isApiTokenScope,
  isConsentScope,
  isFullAccess,
  LEGACY_OAUTH_SCOPE,
  SCOPE_BUNDLES
} from './scopes.js';
export type { ApiTokenScope, ConsentScope } from './scopes.js';
export type { Provenance } from './provenance.js';
export {
  AddCollaboratorRequest,
  AddExternalRecipientRequest,
  AddExternalRecipientResponse,
  AddVersionForm,
  AddVersionResponse,
  AdminAdoptionBlock,
  AdminEngagementBlock,
  AdminOperationalBlock,
  AdminStatsBucket,
  AdminStatsResponse,
  AnchorData,
  knownAnchor,
  UnknownAnchor,
  ApiErrorBody,
  ApiTokensListResponse,
  ApiTokenSummary,
  AuthCallbackQuery,
  AuthorizationKind,
  AuthorizationsListResponse,
  AuthorizationSummary,
  AuthStateCookie,
  BearerAuthorization,
  Collaborator,
  COLLABORATOR_ROLES,
  CollaboratorRole,
  CollaboratorsListResponse,
  CommentBodyRequest,
  CommentDTO,
  CreateCommentResponse,
  CreateExternalShareResponse,
  CreateServiceAccountRequest,
  CreateServiceAccountResponse,
  CreateThreadRequest,
  CreateThreadResponse,
  CreateTokenRequest,
  CreateTokenResponse,
  DailyPoint,
  DailyStackPoint,
  DeletedDocumentEntry,
  DeleteDocumentResponse,
  DocumentDetail,
  DocumentDetailResponse,
  DocumentPatchRequest,
  DocumentPatchResponse,
  DocumentSummary,
  ElementPathAnchor,
  EVENT_NAMESPACE_RE,
  EVENT_TYPE_RE,
  EventIdCursor,
  EventInput,
  EventNamespaceFilter,
  EventRowDTO,
  EventsListResponse,
  EventsPageLimit,
  EventTypeFilter,
  ExternalRecipientDto,
  ExternalShareDto,
  ExternalShareResponse,
  ExternalShareViewsResponse,
  ExternalViewEventDto,
  FolderDTO,
  FolderNameRequest,
  HistogramBucket,
  isCollaboratorRole,
  LibraryDocument,
  LibraryResponse,
  MAX_COMMENT_BODY_LENGTH,
  MAX_EVENT_NAMESPACE_LENGTH,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENT_TYPE_LENGTH,
  MAX_EVENTS_PER_BATCH,
  MentionableUser,
  MentionableUsersResponse,
  MeResponse,
  OAuthAuthorizationCodeTokenRequest,
  OAuthClientRegistrationRequest,
  OAuthErrorBody,
  OAuthRefreshTokenRequest,
  OAuthServerMetadata,
  OAuthTokenGrantType,
  OAuthTokenResponse,
  OidcIdentityClaims,
  OkResponse,
  PRIMER_EVENT_NAMESPACE,
  PrimerAgentHeader,
  ProvenanceDTO,
  ProvenanceKind,
  PublishExternalShareRequest,
  RequestExternalCodeRequest,
  ReturnTo,
  SendEventsRequest,
  SendEventsResponse,
  ServiceAccountsListResponse,
  ServiceAccountSummary,
  SetDocumentFolderRequest,
  ShareSessionResponse,
  TextRangeAnchor,
  ThreadAnchor,
  ThreadDTO,
  ThreadFlowPoint,
  ThreadsListResponse,
  TopCommenter,
  TopDocument,
  UpdateAuthorizationRequest,
  UpdateCollaboratorRequest,
  UploadErrorResponse,
  UploadForm,
  UploadResponse,
  UserDTO,
  UserLookupEmail,
  UserLookupResponse,
  UserSearchHit,
  UserSearchResponse,
  VerifyExternalCodeRequest,
  VersionNote,
  VersionPatchRequest,
  VersionsListResponse,
  VersionSummary,
  VersionSummaryDTO,
  ViewerRole
} from './schemas/index.js';
export type { EventPayloadIssue } from './schemas/index.js';

// The anchor shapes (stored in threads.anchor and returned by the threads
// endpoints) and the response DTOs are Zod schemas in schemas/responses.ts,
// each type inferred from its schema; they are re-exported above.

// ───────────────────── Validation helpers ─────────────────────
// The anchor guards, used to check untrusted anchor payloads at the edges of
// the system. They live in anchors.ts so the request schemas can use them.

export { isElementPathAnchor, isTextRangeAnchor } from './anchors.js';

// ───────────────────── REST API DTOs ─────────────────────
// Types and constants that no schema carries.

export type UploadErrorCode =
  | 'validation_failed'
  | 'parse_failed'
  | 'too_large'
  | 'bad_extension'
  | 'bad_content_type'
  | 'missing_title'
  | 'missing_file'
  | 'internal';

/** How long after deleting a comment its author may still undo the delete.
 *  Enforced by POST /api/comments/:id/restore; the web UI shows the Undo
 *  affordance for exactly this window so client and server agree. */
export const COMMENT_UNDO_WINDOW_MS = 15 * 60 * 1000;

// ───────────────────── Document events (wire contract) ─────────────────────
// Structured document events (issue #78): typed JSON payloads written by
// tooling, humans (via the consent-gated companion path), or agents, stored
// on a document as an append-only, access-controlled stream. Primer enforces
// behavior ONLY on its own columns (id → ordering, authorId → attribution,
// audience → read scope, namespace/type → validation + filtering); `payload`
// is opaque data Primer never interprets, and NOTHING consuming these rows
// may treat a payload as instructions to execute — payloads are always
// untrusted data to parse and validate.

/** Per-row read scope. REQUIRED on write — there is no default, because a
 *  default would be an implicit behavior and every writer is code that can
 *  state intent.
 *  - `author`: readable by the row's author + the document owner.
 *  - `collaborators`: readable by all authenticated document collaborators
 *    (owner included).
 *  - `artifact`: readable by the same set as `collaborators`, AND the
 *    companion relays the row into the sandboxed artifact iframe. This tier
 *    is the injection boundary — whether the row may become input to
 *    untrusted artifact code running in every viewer's browser — so it must
 *    never be collapsed into `collaborators`. */
export type EventAudience = 'author' | 'collaborators' | 'artifact';

export function isEventAudience(v: unknown): v is EventAudience {
  return v === 'author' || v === 'collaborators' || v === 'artifact';
}

/** A person as a record names them: as they were when the change was made. */
export interface RecordPerson {
  id: string;
  email: string;
  name: string;
}

/** The changes Primer records as events in `primer` (spec D7). Each row's
 *  `authorId` is the principal and `via` says which authorization made the
 *  change. They carry audience `author`: the acting principal and the
 *  document owner read them. Payloads carry the facts themselves, so a record
 *  reads correctly after the rows it names change; comment records carry ids,
 *  never bodies. A record is written only when the change happened: a no-op
 *  write (reopening an open thread, setting the same note) records nothing. */
export interface PrimerEventPayloads {
  'document-created': { title: string; visibility: string };
  'document-updated': {
    title?: { from: string; to: string };
    description?: { from: string | null; to: string | null };
  };
  'visibility-changed': { from: string; to: string };
  'document-deleted': { title: string };
  'document-restored': { title: string };
  'version-added': { versionNumber: number };
  'version-note-updated': { versionNumber: number; note: string | null };
  'collaborator-added': { person: RecordPerson; role: CollaboratorRole };
  'collaborator-role-changed': { person: RecordPerson; from: CollaboratorRole; to: CollaboratorRole };
  'collaborator-removed': { person: RecordPerson; role: CollaboratorRole };
  'external-share-created': { shareId: string };
  'external-share-revoked': { shareId: string };
  'external-share-published': { shareId: string; versionNumber: number };
  'external-recipient-added': { shareId: string; recipientId: string; email: string };
  'external-recipient-removed': { shareId: string; recipientId: string; email: string };
  /** `commentId` names the opening comment. */
  'thread-created': {
    threadId: string;
    commentId: string;
    anchor: AnchorData['type'];
  };
  'comment-created': { threadId: string; commentId: string };
  'thread-resolved': { threadId: string };
  'thread-reopened': { threadId: string };
  'comment-edited': { threadId: string; commentId: string };
  'comment-deleted': { threadId: string; commentId: string };
  'comment-restored': { threadId: string; commentId: string };
}

export type PrimerEventType = keyof PrimerEventPayloads;