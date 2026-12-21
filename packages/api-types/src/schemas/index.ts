// Zod schemas for the wire contract. Each schema's type is inferred from it,
// so the runtime check and the static type cannot drift apart. Re-exports are
// explicit so the package's public surface is visible in one place.
export { AuthStateCookie, OidcIdentityClaims } from './auth.js';
export { ApiErrorBody } from './errors.js';
export {
  AddCollaboratorRequest,
  COLLABORATOR_ROLES,
  CollaboratorRole,
  isCollaboratorRole,
  UpdateCollaboratorRequest
} from './collaborators.js';
export { FolderNameRequest, SetDocumentFolderRequest } from './folders.js';
export { UploadForm } from './upload.js';
export { AddVersionForm, DocumentPatchRequest, VersionNote, VersionPatchRequest } from './documents.js';
export {
  AddExternalRecipientRequest,
  PublishExternalShareRequest,
  RequestExternalCodeRequest,
  VerifyExternalCodeRequest
} from './externalShare.js';
export {
  EVENT_NAMESPACE_RE,
  EVENT_TYPE_RE,
  EventIdCursor,
  EventInput,
  EventNamespaceFilter,
  EventsPageLimit,
  EventTypeFilter,
  MAX_EVENT_NAMESPACE_LENGTH,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENT_TYPE_LENGTH,
  MAX_EVENTS_PER_BATCH,
  PRIMER_EVENT_NAMESPACE,
  SendEventsRequest
} from './events.js';
export type { EventPayloadIssue } from './events.js';
export {
  AuthCallbackQuery,
  BearerAuthorization,
  PrimerAgentHeader,
  ReturnTo,
  UserLookupEmail
} from './reads.js';
export {
  OAuthAuthorizationCodeTokenRequest,
  OAuthClientRegistrationRequest,
  OAuthRefreshTokenRequest,
  OAuthTokenGrantType
} from './oauth.js';
export {
  AuthorizationKind,
  CreateServiceAccountRequest,
  CreateTokenRequest,
  UpdateAuthorizationRequest
} from './tokens.js';
export { CommentBodyRequest, CreateThreadRequest, MAX_COMMENT_BODY_LENGTH } from './threads.js';
export {
  AddExternalRecipientResponse,
  AddVersionResponse,
  AdminAdoptionBlock,
  AdminEngagementBlock,
  AdminOperationalBlock,
  AdminStatsBucket,
  AdminStatsResponse,
  AnchorData,
  knownAnchor,
  UnknownAnchor,
  ApiTokensListResponse,
  ApiTokenSummary,
  AuthorizationsListResponse,
  AuthorizationSummary,
  Collaborator,
  CollaboratorsListResponse,
  CommentDTO,
  CreateCommentResponse,
  CreateExternalShareResponse,
  CreateServiceAccountResponse,
  CreateThreadResponse,
  CreateTokenResponse,
  DailyPoint,
  DailyStackPoint,
  DeletedDocumentEntry,
  DeleteDocumentResponse,
  DocumentDetail,
  DocumentDetailResponse,
  DocumentPatchResponse,
  DocumentSummary,
  ElementPathAnchor,
  EventRowDTO,
  EventsListResponse,
  ExternalRecipientDto,
  ExternalShareDto,
  ExternalShareResponse,
  ExternalShareViewsResponse,
  ExternalViewEventDto,
  FolderDTO,
  HistogramBucket,
  LibraryDocument,
  LibraryResponse,
  MentionableUser,
  MentionableUsersResponse,
  MeResponse,
  OAuthErrorBody,
  OAuthServerMetadata,
  OAuthTokenResponse,
  OkResponse,
  ProvenanceDTO,
  ProvenanceKind,
  SendEventsResponse,
  ServiceAccountsListResponse,
  ServiceAccountSummary,
  ShareSessionResponse,
  TextRangeAnchor,
  ThreadAnchor,
  ThreadDTO,
  ThreadFlowPoint,
  ThreadsListResponse,
  TopCommenter,
  TopDocument,
  UploadErrorResponse,
  UploadResponse,
  UserDTO,
  UserLookupResponse,
  UserSearchHit,
  UserSearchResponse,
  VersionsListResponse,
  VersionSummary,
  VersionSummaryDTO,
  ViewerRole
} from './responses.js';
