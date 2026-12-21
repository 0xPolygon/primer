import type { z } from 'zod';

import { describe, expect, it } from 'vitest';

import { isElementPathAnchor, isTextRangeAnchor } from '../anchors.js';
import { ApiErrorBody } from './errors.js';
import {
  AddExternalRecipientResponse,
  AddVersionResponse,
  AdminStatsResponse,
  AnchorData,
  AuthorizationsListResponse,
  Collaborator,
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
    ['documents: PATCH body with neither shape', DocumentPatchResponse, { id: 'doc-1' }],
    ['versions: sizeBytes as a string', VersionsListResponse, { versions: [{ ...version, sizeBytes: '1024' }] }],
    ['threads: a text-range anchor without its selected text', ThreadsListResponse, { threads: [{ ...thread, anchor: { type: 'text-range', start: 0, end: 3 } }], asOf: T }],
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

  it('names the anchor, not its type, when a known anchor is malformed', () => {
    const result = ThreadsListResponse.safeParse({ threads: [{ ...thread, anchor: { type: 'text-range', start: 0, end: 3 } }], asOf: T });
    expect(result.success).equal(false);
    expect(result.error?.issues[0]?.path).deep.equal(['threads', 0, 'anchor']);
  });
});

// A newer server may send a value this client does not list: a new role,
// visibility, scope or audience. The client must keep the whole response, and
// the value itself, rather than refuse the body, or every installed client
// breaks the day the server adds one.
describe('response schemas and values the client does not list', () => {
  interface Probe {
    name: string;
    sent: unknown;
    read: () => { parsed: boolean; value: unknown };
  }

  function probe<S extends z.ZodType>(args: {
    name: string;
    schema: S;
    body: unknown;
    sent: unknown;
    read: (parsed: z.output<S>) => unknown;
  }): Probe {
    const { name, schema, body, sent, read } = args;
    return {
      name,
      sent,
      read: () => {
        const result = schema.safeParse(body);
        return result.success ? { parsed: true, value: read(result.data) } : { parsed: false, value: undefined };
      }
    };
  }

  it('keeps a value the client does not list, in every field whose values can grow', () => {
    const detail = { document: { ...summary, externallyShared: false }, latestVersion: version, myRole: 'owner' };
    const libraryEntry = { ...summary, ownership: 'mine', threadCount: 0, activeThreadCount: 0, lastActivityAt: T, folderId: null };
    const authorization = { kind: 'api_key', id: 'tok-1', label: 'CI', scopes: ['documents:read'], createdAt: T, lastUsedAt: null, expiresAt: null };
    const probes: Probe[] = [
      probe({
        name: 'ProvenanceDTO.kind',
        schema: ThreadDTO,
        body: { ...thread, resolvedVia: { ...via, kind: 'device_code' } },
        sent: 'device_code',
        read: (p) => p.resolvedVia?.kind
      }),
      probe({
        name: 'ThreadDTO.anchor of an unknown kind',
        schema: ThreadDTO,
        body: { ...thread, anchor: { type: 'point', x: 1 } },
        sent: { type: 'point', x: 1 },
        read: (p) => p.anchor
      }),
      probe({
        name: 'DocumentDetailResponse visibility',
        schema: DocumentDetailResponse,
        body: { ...detail, document: { ...detail.document, visibility: 'public' } },
        sent: 'public',
        read: (p) => p.document.visibility
      }),
      probe({
        name: 'DocumentPatchResponse visibility, publish-only arm',
        schema: DocumentPatchResponse,
        body: { id: 'doc-1', visibility: 'public' },
        sent: 'public',
        read: (p) => p.visibility
      }),
      probe({
        name: 'LibraryResponse visibility',
        schema: LibraryResponse,
        body: { folders: [], documents: [{ ...libraryEntry, visibility: 'public' }], recentlyDeleted: [] },
        sent: ['public'],
        read: (p) => p.documents.map((d) => d.visibility)
      }),
      probe({
        name: 'LibraryResponse ownership',
        schema: LibraryResponse,
        body: { folders: [], documents: [{ ...libraryEntry, ownership: 'team' }], recentlyDeleted: [] },
        sent: ['team'],
        read: (p) => p.documents.map((d) => d.ownership)
      }),
      probe({
        name: 'DocumentDetailResponse.myRole',
        schema: DocumentDetailResponse,
        body: { ...detail, myRole: 'auditor' },
        sent: 'auditor',
        read: (p) => p.myRole
      }),
      probe({
        name: 'CollaboratorsListResponse role',
        schema: CollaboratorsListResponse,
        body: { collaborators: [{ userId: 'u-2', displayName: 'Bo', role: 'reviewer', grantedBy: 'u-1', createdAt: T }] },
        sent: ['reviewer'],
        read: (p) => p.collaborators.map((c) => c.role)
      }),
      probe({
        name: 'AdminStatsResponse.rangeDays',
        schema: AdminStatsResponse,
        body: { ...adminStats, rangeDays: 90 },
        sent: 90,
        read: (p) => p.rangeDays
      }),
      probe({
        name: 'CreateTokenResponse scopes',
        schema: CreateTokenResponse,
        body: { token: 'primer_pat_secret', summary: { ...tokenSummary, scopes: ['documents:read', 'folders:admin'] } },
        sent: ['documents:read', 'folders:admin'],
        read: (p) => p.summary.scopes
      }),
      probe({
        name: 'AuthorizationsListResponse scopes',
        schema: AuthorizationsListResponse,
        body: { authorizations: [{ ...authorization, scopes: ['folders:admin'] }] },
        sent: [['folders:admin']],
        read: (p) => p.authorizations.map((a) => a.scopes)
      }),
      probe({
        name: 'AuthorizationsListResponse kind',
        schema: AuthorizationsListResponse,
        body: { authorizations: [{ ...authorization, kind: 'device_grant' }] },
        sent: ['device_grant'],
        read: (p) => p.authorizations.map((a) => a.kind)
      }),
      probe({
        name: 'EventRowDTO.audience',
        schema: EventRowDTO,
        body: { ...eventRow, audience: 'reviewers' },
        sent: 'reviewers',
        read: (p) => p.audience
      })
    ];

    const failed = probes
      .filter((p) => {
        const { parsed, value } = p.read();
        return !parsed || JSON.stringify(value) !== JSON.stringify(p.sent);
      })
      .map((p) => p.name);
    expect(failed).deep.equal([]);
  });
});

// The MCP server is published separately from the API, so it must read what
// the last release, @primer/api 0.5.0 (release commit ba7f9136), sends. Each
// body below is built from that release's route; the file:line is at ba7f9136.
// These cover every schema apps/mcp/src/client.ts and login.ts parse.
describe('response schemas read the bodies @primer/api 0.5.0 sends', () => {
  const comment050 = {
    // apps/api/src/routes/threads.ts:92-102 (commentToDTO): no `via`.
    id: 'c-1',
    threadId: 'th-1',
    authorId: 'u-1',
    authorDisplayName: 'Ada',
    body: 'hello',
    createdAt: T,
    updatedAt: null,
    deletedAt: null,
    mentions: []
  };
  const thread050 = {
    // apps/api/src/routes/threads.ts:105-117 (threadToDTO): no `resolvedVia`.
    id: 'th-1',
    versionId: 'v-1',
    anchor: { type: 'text-range', selectorText: 'hello', start: 0, end: 5 },
    resolvedAt: null,
    resolvedBy: null,
    resolvedByDisplayName: null,
    createdAt: T,
    comments: [comment050]
  };
  const eventRow050 = {
    // apps/api/src/lib/events.ts:294-309 (rowToDTO): no `via`; versionId only
    // when the writer declared one.
    id: 42,
    documentId: 'doc-1',
    authorId: 'u-1',
    audience: 'collaborators',
    namespace: 'primer.test',
    type: 'noted',
    payload: { ok: true },
    createdAt: T
  };

  const cases: Array<[string, { safeParse: (v: unknown) => { success: boolean } }, unknown]> = [
    // apps/api/src/routes/me.ts:12-18: no isServiceAccount.
    ['MeResponse (whoami), me.ts:12', MeResponse, { id: 'u-1', email: 'a@x.test', displayName: 'Ada', isAdmin: false }],
    // apps/api/src/routes/documents.ts:76-107.
    ['DocumentDetailResponse, documents.ts:76', DocumentDetailResponse, { document: { ...summary, externallyShared: false }, latestVersion: version, myRole: 'editor' }],
    // apps/api/src/routes/documents.ts:338-350.
    ['VersionsListResponse, documents.ts:338', VersionsListResponse, { versions: [version] }],
    // apps/api/src/routes/threads.ts:259-262.
    ['ThreadsListResponse, threads.ts:259', ThreadsListResponse, { threads: [thread050, { ...thread050, id: 'th-2', resolvedAt: T, resolvedBy: 'u-1', resolvedByDisplayName: 'Ada', comments: [{ ...comment050, deletedAt: T, body: '' }] }], asOf: T }],
    // apps/api/src/routes/upload.ts:112.
    ['UploadResponse, upload.ts:112', UploadResponse, { documentId: 'doc-1', versionId: 'v-1', url: '/d/doc-1' }],
    // apps/api/src/routes/documents.ts:470-475.
    ['AddVersionResponse, documents.ts:470', AddVersionResponse, { versionId: 'v-2', versionNumber: 2, url: '/d/doc-1' }],
    // apps/api/src/routes/events.ts:194 with lib/events.ts:491.
    ['EventsListResponse, events.ts:194', EventsListResponse, { events: [eventRow050, { ...eventRow050, id: 43, versionId: 'v-1' }], nextPageToken: 'p' }],
    // apps/api/src/routes/events.ts:130.
    ['SendEventsResponse, events.ts:130', SendEventsResponse, { events: [eventRow050] }],
    // apps/api/src/routes/users.ts:44.
    ['UserLookupResponse, users.ts:44', UserLookupResponse, { id: 'u-2' }],
    // apps/api/src/routes/collaborators.ts:159-166.
    ['Collaborator, collaborators.ts:159', Collaborator, { userId: 'u-2', displayName: 'Bo', role: 'commenter', grantedBy: 'u-1', createdAt: T }],
    // apps/api/src/routes/tokens.ts:50.
    ['OkResponse, tokens.ts:50', OkResponse, { ok: true }],
    // apps/api/src/routes/documents.ts:42 and routes/events.ts:115.
    ['ApiErrorBody, documents.ts:42', ApiErrorBody, { error: 'not_found' }],
    ['ApiErrorBody with a message, events.ts:115', ApiErrorBody, { error: 'bad_request', message: 'm' }],
    // apps/api/src/auth/oauth/metadata.ts:11-22.
    ['OAuthServerMetadata, metadata.ts:11', OAuthServerMetadata, { issuer: 'https://p.test', authorization_endpoint: 'https://p.test/oauth/authorize', token_endpoint: 'https://p.test/oauth/token', registration_endpoint: 'https://p.test/oauth/register', revocation_endpoint: 'https://p.test/oauth/revoke', response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['primer'] }],
    // apps/api/src/auth/oauth/token.ts:119-125 and 201-207.
    ['OAuthTokenResponse, token.ts:119', OAuthTokenResponse, { access_token: 'a', token_type: 'bearer', expires_in: 3600, refresh_token: 'r', scope: 'primer' }],
    // apps/api/src/auth/oauth/token.ts:21.
    ['OAuthErrorBody, token.ts:21', OAuthErrorBody, { error: 'invalid_grant', error_description: 'd' }]
  ];

  for (const [name, schema, body] of cases) {
    it(name, () => {
      expect(schema.safeParse(body).success).equal(true);
    });
  }
});

// A read is never stricter than the write: the server stores a thread's anchor
// as the write guard let it through and returns it as stored, so whatever the
// guard accepts must parse on read, with every key kept. Otherwise one such
// thread makes a version's whole thread list unreadable.
describe('anchor read schemas accept everything the write guard accepts', () => {
  const position = { type: 'text-range', selectorText: 't', start: 1, end: 5 };
  const legacy = { type: 'text-range', selectorText: 't', prefix: '', suffix: '', containerPath: 'body' };
  const element = { type: 'element-path', path: 'p', innerHash: 'h' };
  const accepted: Array<[string, Record<string, unknown>]> = [
    ['text-range, position shape', position],
    ['text-range, legacy shape', legacy],
    ['legacy shape with a wrong-typed start and end', { ...legacy, start: 'x', end: {} }],
    ['position shape with a numeric prefix', { ...position, prefix: 5 }],
    ['position shape with a null containerPath', { ...position, containerPath: null }],
    ['position shape with a wrong-typed suffix', { ...position, suffix: [1] }],
    ['text-range with an extra key', { ...position, color: 'red', nested: { a: 1 } }],
    ['element-path', element],
    ['element-path with a numeric innerText', { ...element, innerText: 5 }],
    ['element-path with an extra key', { ...element, extra: true }]
  ];

  for (const [name, anchor] of accepted) {
    it(name, () => {
      expect(isTextRangeAnchor(anchor) || isElementPathAnchor(anchor)).equal(true);
      const parsed = AnchorData.safeParse(anchor);
      expect(parsed.success).equal(true);
      expect(parsed.data).deep.equal(anchor);
    });
  }

  it('a thread list holding such anchors parses, anchors kept as stored', () => {
    const anchors = accepted.map(([, anchor]) => anchor);
    const body = { threads: anchors.map((anchor, i) => ({ ...thread, id: `th-${i}`, anchor })), asOf: T };
    const parsed = ThreadsListResponse.safeParse(body);
    expect(parsed.success).equal(true);
    expect(parsed.data?.threads.map((t) => t.anchor)).deep.equal(anchors);
  });
});
