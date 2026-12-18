import { describe, expect, it } from 'vitest';

import {
  AddExternalRecipientResponse,
  AddVersionResponse,
  AdminStatsResponse,
  AuthorizationsListResponse,
  CollaboratorsListResponse,
  CreateCommentResponse,
  CreateExternalShareResponse,
  CreateServiceAccountResponse,
  CreateThreadResponse,
  CreateTokenResponse,
  DeleteDocumentResponse,
  DocumentDetailResponse,
  DocumentPatchResponse,
  DocumentSummary,
  EventRowDTO,
  EventsListResponse,
  ExternalShareResponse,
  ExternalShareViewsResponse,
  FolderDTO,
  LibraryResponse,
  MeResponse,
  MentionableUsersResponse,
  OAuthErrorBody,
  OAuthServerMetadata,
  OAuthTokenResponse,
  OkResponse,
  SendEventsResponse,
  ServiceAccountsListResponse,
  ShareSessionResponse,
  ThreadDTO,
  ThreadsListResponse,
  UploadErrorResponse,
  UploadResponse,
  UserDTO,
  UserLookupResponse,
  UserSearchResponse,
  VersionsListResponse,
  VersionSummaryDTO
} from './responses.js';

// Each body below is shaped like what the route handler builds today (see the
// schema's doc comment for the route). A schema that refuses one of these
// would make a client refuse a response the server really sends.

const T = '2026-12-18T12:00:00.000Z';
const via = { kind: 'api_key', authId: 'tok-1', label: 'CI', agent: { id: 'claude', label: 'Claude' } };
const sessionVia = { kind: 'session', authId: null, label: null, agent: null };
const summary = {
  id: 'doc-1',
  title: 'Spec',
  description: null,
  uploaderId: 'u-1',
  uploaderDisplayName: 'Ada',
  visibility: 'org',
  createdAt: T
};
const version = { id: 'v-1', versionNumber: 2, versionNote: null, sizeBytes: 1024, createdAt: T };
const comment = {
  id: 'c-1',
  threadId: 't-1',
  authorId: 'u-1',
  authorDisplayName: 'Ada',
  body: '',
  createdAt: T,
  updatedAt: null,
  deletedAt: T,
  mentions: ['u-2'],
  via: null
};
const thread = {
  id: 't-1',
  versionId: 'v-1',
  anchor: { type: 'text-range', selectorText: 'hello', start: 0, end: 5 },
  resolvedAt: T,
  resolvedBy: 'u-1',
  resolvedByDisplayName: 'Ada',
  resolvedVia: via,
  createdAt: T,
  comments: [comment]
};
const openLegacyThread = {
  ...thread,
  anchor: { type: 'text-range', selectorText: 'hi', prefix: 'a', suffix: 'b', containerPath: 'p' },
  resolvedAt: null,
  resolvedBy: null,
  resolvedByDisplayName: null,
  resolvedVia: null,
  comments: []
};
const elementThread = {
  ...openLegacyThread,
  anchor: { type: 'element-path', path: 'div>p', innerHash: 'abc' }
};
const tokenSummary = {
  id: 'tok-1',
  name: 'CI',
  tokenPrefix: 'abcd1234',
  scopes: ['documents:read', 'documents:write'],
  createdAt: T,
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null
};
const serviceAccount = {
  id: 'service-glean',
  name: 'Glean',
  email: 'glean@service.invalid',
  createdAt: T,
  canMintKeys: true,
  tokens: [{ ...tokenSummary, revokedAt: T }]
};
const eventRow = {
  id: 42,
  documentId: 'doc-1',
  authorId: 'u-1',
  audience: 'artifact',
  namespace: 'review',
  type: 'vote',
  payload: { choice: 'yes' },
  createdAt: T,
  via
};
const daily = [{ date: '2026-12-18', value: 3 }];
const adminStats = {
  users: { total: 3, last7d: 1 },
  documents: { total: 3, last7d: 1 },
  versions: { total: 3, last7d: 1 },
  threads: { total: 3, last7d: 1 },
  comments: { total: 3, last7d: 1 },
  documentViews: { total: 3, last7d: 1 },
  rangeDays: 30,
  adoption: {
    createdPerDay: [{ date: '2026-12-18', documents: 1, versions: 2, comments: 3 }],
    activeUsersPerDay: daily,
    cumulativeUsers: daily
  },
  engagement: {
    topDocumentsByViewers: [{ title: 'Spec', viewers: 2 }],
    topCommenters: [{ displayName: 'Ada', comments: 4 }],
    viewersPerDocHistogram: [{ bucket: '1', count: 2 }]
  },
  operational: {
    storageBytesPerDay: daily,
    threadsOpenedVsResolved: [{ date: '2026-12-18', opened: 1, resolved: 0 }],
    openThreadsAgingOver14d: { count: 0, sparkline: [] }
  }
};

describe('response schemas accept the bodies the server sends', () => {
  const cases: Array<[string, { safeParse: (v: unknown) => { success: boolean } }, unknown]> = [
    ['UserDTO (MCP whoami reads /api/me)', UserDTO, { id: 'u-1', email: 'a@x.test', displayName: 'Ada', isAdmin: false, isServiceAccount: false }],
    ['MeResponse', MeResponse, { id: 'u-1', email: 'a@x.test', displayName: 'Ada', isAdmin: true, isServiceAccount: false }],
    ['MentionableUsersResponse', MentionableUsersResponse, { users: [{ id: 'u-2', displayName: 'Bo', email: 'b@x.test' }] }],
    ['UserSearchResponse, empty query', UserSearchResponse, { users: [] }],
    ['UserLookupResponse', UserLookupResponse, { id: 'u-2' }],
    ['DocumentDetailResponse', DocumentDetailResponse, { document: { ...summary, externallyShared: false }, latestVersion: version, myRole: 'stranger' }],
    ['DocumentPatchResponse, full document', DocumentPatchResponse, { ...summary, description: 'd', visibility: 'private' }],
    ['DocumentPatchResponse, publish-only credential', DocumentPatchResponse, { id: 'doc-1', visibility: 'private' }],
    ['DeleteDocumentResponse', DeleteDocumentResponse, { id: 'doc-1', deletedAt: T }],
    ['DocumentSummary (restore)', DocumentSummary, { ...summary, uploaderDisplayName: '' }],
    ['VersionsListResponse', VersionsListResponse, { versions: [version, { ...version, versionNote: 'first' }] }],
    ['AddVersionResponse', AddVersionResponse, { versionId: 'v-2', versionNumber: 3, url: '/d/doc-1' }],
    ['VersionSummaryDTO (note edit)', VersionSummaryDTO, version],
    ['UploadResponse', UploadResponse, { documentId: 'doc-1', versionId: 'v-1', url: '/d/doc-1' }],
    ['UploadErrorResponse, a code outside UploadErrorCode', UploadErrorResponse, { error: 'invalid_body', message: "visibility must be 'org' or 'private'" }],
    ['FolderDTO', FolderDTO, { id: 'f-1', name: 'Specs', docCount: 0 }],
    [
      'LibraryResponse',
      LibraryResponse,
      {
        folders: [{ id: 'f-1', name: 'Specs', docCount: 1 }],
        documents: [{ ...summary, ownership: 'collaborator', threadCount: 2, activeThreadCount: 1, lastActivityAt: T, folderId: null }],
        recentlyDeleted: [{ id: 'doc-2', title: 'Old', deletedAt: T, daysRemaining: 0 }]
      }
    ],
    ['ThreadsListResponse', ThreadsListResponse, { threads: [thread, openLegacyThread, elementThread], asOf: T }],
    ['CreateThreadResponse', CreateThreadResponse, { ...openLegacyThread, commentId: 'c-9' }],
    ['ThreadDTO (resolve)', ThreadDTO, thread],
    ['CreateCommentResponse', CreateCommentResponse, { comment: { ...comment, body: 'hi', deletedAt: null, via: sessionVia }, thread }],
    [
      'CollaboratorsListResponse',
      CollaboratorsListResponse,
      { collaborators: [{ userId: 'u-2', displayName: 'Bo', role: 'responder', grantedBy: 'u-1', createdAt: T }] }
    ],
    ['AdminStatsResponse', AdminStatsResponse, adminStats],
    ['CreateTokenResponse', CreateTokenResponse, { token: 'primer_pat_secret', summary: tokenSummary }],
    [
      'AuthorizationsListResponse',
      AuthorizationsListResponse,
      {
        authorizations: [
          { kind: 'api_key', id: 'tok-1', label: 'CI', scopes: ['documents:read'], createdAt: T, lastUsedAt: T, expiresAt: T, tokenPrefix: 'abcd' },
          { kind: 'oauth_grant', id: 'g-1', label: 'Claude', scopes: [], createdAt: T, lastUsedAt: null, expiresAt: null, clientName: 'Claude' },
          { kind: 'oauth_grant', id: 'g-2', label: 'host', scopes: ['events:write'], createdAt: T, lastUsedAt: null, expiresAt: null, callbackHost: 'example.test' }
        ]
      }
    ],
    ['ServiceAccountsListResponse', ServiceAccountsListResponse, { serviceAccounts: [serviceAccount] }],
    ['CreateServiceAccountResponse', CreateServiceAccountResponse, { serviceAccount: { ...serviceAccount, tokens: [] } }],
    ['ExternalShareResponse, no share', ExternalShareResponse, { share: null, recipients: [], emailEnabled: false }],
    [
      'ExternalShareResponse, a share',
      ExternalShareResponse,
      {
        emailEnabled: true,
        share: { id: 's-1', shareToken: 'tok', publishedVersionId: null, publishedVersionNumber: null, createdAt: T },
        recipients: [{ id: 'r-1', email: 'x@y.test', createdAt: T, expiresAt: T, revokedAt: null, firstViewedAt: null, viewCount: 0, lastViewedAt: null }]
      }
    ],
    ['ExternalShareViewsResponse', ExternalShareViewsResponse, { views: [{ id: 'w-1', email: 'x@y.test', versionNumber: 1, viewedAt: T }], total: 1 }],
    ['CreateExternalShareResponse', CreateExternalShareResponse, { share: { id: 's-1', shareToken: 'tok' } }],
    ['AddExternalRecipientResponse', AddExternalRecipientResponse, { recipient: { id: 'r-1', email: 'x@y.test', expiresAt: T } }],
    ['OkResponse', OkResponse, { ok: true }],
    ['ShareSessionResponse, not verified', ShareSessionResponse, { authenticated: false }],
    ['ShareSessionResponse, verified', ShareSessionResponse, { authenticated: true, documentTitle: 'Spec', published: false }],
    ['EventsListResponse', EventsListResponse, { events: [eventRow, { ...eventRow, id: 43, versionId: 'v-1', payload: null, via: null }], nextPageToken: null }],
    ['SendEventsResponse', SendEventsResponse, { events: [eventRow] }],
    ['EventRowDTO (SSE row)', EventRowDTO, { ...eventRow, payload: [1, 'two'] }],
    [
      'OAuthServerMetadata',
      OAuthServerMetadata,
      {
        issuer: 'https://primer.test',
        authorization_endpoint: 'https://primer.test/oauth/authorize',
        token_endpoint: 'https://primer.test/oauth/token',
        registration_endpoint: 'https://primer.test/oauth/register',
        scopes_supported: ['read']
      }
    ],
    ['OAuthTokenResponse', OAuthTokenResponse, { access_token: 'a', token_type: 'bearer', expires_in: 3600, refresh_token: 'r', scope: 'read write' }],
    ['OAuthErrorBody, RFC 6749 shape', OAuthErrorBody, { error: 'invalid_grant', error_description: 'unknown refresh_token' }],
    ['OAuthErrorBody, rate limit', OAuthErrorBody, { error: 'rate_limited' }]
  ];

  for (const [name, schema, body] of cases) {
    it(name, () => {
      expect(schema.safeParse(body).success).equal(true);
    });
  }

  it('keeps an event payload exactly as sent', () => {
    const payload = { nested: { list: [1, null, 'x'] } };
    expect(EventRowDTO.parse({ ...eventRow, payload }).payload).deep.equal(payload);
  });

  it('omits versionId when the server omits it', () => {
    expect(EventRowDTO.parse(eventRow)).not.property('versionId');
  });
});

describe('response schemas refuse malformed bodies', () => {
  const cases: Array<[string, { safeParse: (v: unknown) => { success: boolean } }, unknown]> = [
    ['users: displayName missing', MeResponse, { id: 'u-1', email: 'a@x.test', isAdmin: false, isServiceAccount: false }],
    ['documents: unknown visibility', DocumentDetailResponse, { document: { ...summary, visibility: 'public', externallyShared: false }, latestVersion: version, myRole: 'owner' }],
    ['documents: PATCH body with neither shape', DocumentPatchResponse, { id: 'doc-1' }],
    ['versions: sizeBytes as a string', VersionsListResponse, { versions: [{ ...version, sizeBytes: '1024' }] }],
    ['library: unknown ownership', LibraryResponse, { folders: [], documents: [{ ...summary, ownership: 'team', threadCount: 0, activeThreadCount: 0, lastActivityAt: T, folderId: null }], recentlyDeleted: [] }],
    ['threads: anchor of an unknown type', ThreadsListResponse, { threads: [{ ...thread, anchor: { type: 'point', x: 1 } }], asOf: T }],
    ['threads: provenance of an unknown kind', ThreadDTO, { ...thread, resolvedVia: { ...via, kind: 'cookie' } }],
    ['collaborators: role owner', CollaboratorsListResponse, { collaborators: [{ userId: 'u-2', displayName: 'Bo', role: 'owner', grantedBy: 'u-1', createdAt: T }] }],
    ['admin: a range other than 30 days', AdminStatsResponse, { ...adminStats, rangeDays: 7 }],
    ['tokens: an unknown scope', CreateTokenResponse, { token: 't', summary: { ...tokenSummary, scopes: ['admin'] } }],
    ['authorizations: unknown kind', AuthorizationsListResponse, { authorizations: [{ kind: 'cookie', id: 'x', label: 'x', scopes: [], createdAt: T, lastUsedAt: null, expiresAt: null }] }],
    ['external share: recipients missing', ExternalShareResponse, { share: null, emailEnabled: true }],
    ['share session: verified without a title', ShareSessionResponse, { authenticated: true, published: true }],
    ['ok: ok false', OkResponse, { ok: false }],
    ['events: id as a string', EventsListResponse, { events: [{ ...eventRow, id: '42' }], nextPageToken: null }],
    ['events: audience missing', EventRowDTO, { ...eventRow, audience: undefined }],
    ['upload: message missing', UploadErrorResponse, { error: 'too_large' }],
    ['oauth: token response without an access token', OAuthTokenResponse, { token_type: 'bearer', expires_in: 1, refresh_token: 'r', scope: '' }],
    ['oauth: metadata without a token endpoint', OAuthServerMetadata, { issuer: 'i', authorization_endpoint: 'a' }],
    ['a JSON null body', UploadResponse, null]
  ];

  for (const [name, schema, body] of cases) {
    it(name, () => {
      expect(schema.safeParse(body).success).equal(false);
    });
  }
});
