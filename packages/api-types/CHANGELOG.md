# @polygonlabs/primer-api-types

## 0.7.0

### Minor Changes

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `ApiErrorBody`, a Zod schema for the `{ error, message? }` body of every API error, with its type inferred from the schema. Zod is now a runtime dependency of this package.

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - Everything acting for a person is now a named, scoped, revocable authorization: an OAuth grant or an API key. Settings lists both in one place, where each can be renamed or revoked, with its scopes shown as bundles (`read`, `write`, `share`, `share_external`, `delete`), last use and expiry; a connected app can also be narrowed there. New keys require scopes, offer a Full access switch and expire after 90 days unless another expiry is chosen (a service account's own key has no default expiry). Writes record the authorization that made them in `via`, while the author shown stays the person; changes no returned row records are written as events in the `primer` namespace, which event reads return only when asked for with `?namespace=primer`; documents created through one are private unless `visibility: "org"` is sent, and `pnpm --filter @primer/api provision` creates principals and scoped keys from a file, naming every principal by its identity-provider issuer and subject (`"serviceAccount": true` marks a service account). For a principal flagged as a service account, no single key or grant holds full access: keys, OAuth consent and `provision` refuse it, in every form, and Settings offers it no full access. Keys the upgrade gives full access stay as they are until fixed by hand; the provisioning runbook has a query that lists them. Every client signs in with the OAuth authorization code flow and PKCE: callbacks stay on the existing allow-list (the claude.ai connector, plus loopback on any port), the consent page marks every client except a known one (the claude.ai connector, or a hosted platform instance whose callback is under the configured platform domain) as unverified, shows where the access goes and warns when it returns to this computer, and asks for every client except a known one to be confirmed as started by the person ("I started this sign-in myself") before the permissions page, and the old `/api/device` login and its `/device` page are removed (keys it issued keep working).

- [#216](https://github.com/0xPolygon/primer/pull/216) [`f35bd7c`](https://github.com/0xPolygon/primer/commit/f35bd7c6d3d06f52552f5d64f1b5fbb79ce18bed) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Response schemas accept a value they do not list yet for fields whose values can grow, so an installed client keeps reading responses when the server adds one. Those fields are now typed `string`; compare against the exported lists (`ViewerRole`, `CollaboratorRole`, ...) to branch.

  - Opened fields: `ProvenanceDTO.kind`, `visibility` on documents and library entries, `DocumentDetailResponse.myRole`, `LibraryDocument.ownership`, `Collaborator.role`, `scopes` on `ApiTokenSummary` and `AuthorizationSummary`, `AuthorizationSummary.kind` and `EventRowDTO.audience`. `AdminStatsResponse.rangeDays` is now any `number`. The record payload types `PrimerEventPayloads['document-created'].visibility` and `PrimerEventPayloads['visibility-changed'].from` and `.to` are now `string` too.
  - The lists and guards stay exported and closed: `ProvenanceKind`, `ViewerRole`, `CollaboratorRole` with `isCollaboratorRole`, `AuthorizationKind`, `EventAudience` with `isEventAudience`, and `API_TOKEN_SCOPES` with `isApiTokenScope`. Request schemas are unchanged and still refuse a value outside their list.
  - TypeScript: code that assigned one of these fields to its union type no longer compiles. Narrow first, with a guard or a comparison.
  - Anchors: `ThreadDTO.anchor` is now `ThreadAnchor`, which also reads an anchor of a kind this version does not list (`UnknownAnchor`), keeping its type and keys. Use `knownAnchor` to get a `TextRangeAnchor` or `ElementPathAnchor`, or null, before reading shape fields: comparing `anchor.type` no longer narrows. A malformed `text-range` or `element-path` anchor is still refused, and `AnchorData`, used for writes, is unchanged.

### Patch Changes

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add Zod schemas for the API's response bodies, so clients can check what the server sends instead of trusting it.

  - Every response DTO (`DocumentDetailResponse`, `ThreadsListResponse`, `EventsListResponse`, `LibraryResponse` and the rest) is now a Zod schema, with its type inferred from it under the same name. The anchor shapes (`TextRangeAnchor`, `ElementPathAnchor`, `AnchorData`) and `ProvenanceDTO` are schemas too.
  - New schemas cover bodies that had no named type: `DocumentPatchResponse`, `DeleteDocumentResponse`, `CreateThreadResponse`, `CreateCommentResponse`, `CreateExternalShareResponse`, `AddExternalRecipientResponse`, `ShareSessionResponse`, `OkResponse`, and the OAuth bodies the MCP sign-in reads (`OAuthServerMetadata`, `OAuthTokenResponse`, `OAuthErrorBody`).
  - The anchor schemas read every anchor the API accepts when a thread is created: the fields the write check does not cover (`start`, `end`, `prefix`, `suffix`, `containerPath` and `innerText`) are typed `unknown`, and keys beyond the known ones are kept rather than stripped. Narrow those fields where you use them.
  - Fields added to a response since `@primer/api` 0.5.0 are optional, so a client still reads a server that does not send them yet: `CommentDTO.via`, `ThreadDTO.resolvedVia` and `EventRowDTO.via` (absent or `null`), `MeResponse.isServiceAccount` and `ServiceAccountSummary.canMintKeys`.
  - `UploadErrorResponse.error` is now a `string`: the upload route also answers `invalid_body`, which the old type did not list.
  - `Provenance` is now a type alias of `ProvenanceDTO` plus `principal`, with the same fields.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Validate document event requests with Zod schemas; a refused request gets the same status and message as before.

  - `@polygonlabs/primer-api-types` adds `SendEventsRequest` and `EventInput` as Zod schemas, with their types now inferred from them, and schemas for the events list and stream query parameters (`EventIdCursor`, `EventNamespaceFilter`, `EventTypeFilter`, `EventsPageLimit`). The `EventInput` type now also admits `versionId: null`, which the server has always accepted as "no version". The event limits (`MAX_EVENTS_PER_BATCH`, `MAX_EVENT_PAYLOAD_BYTES` and the rest) keep their names and values.
  - The events API checks the batch body and the `since`, `namespace`, `type` and `limit` parameters through those schemas.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `RequestExternalCodeRequest`, `VerifyExternalCodeRequest`, `AddExternalRecipientRequest` and `PublishExternalShareRequest`, Zod schemas for the bodies of the external share requests, with their types inferred from the schemas. `AddExternalRecipientRequest` and `PublishExternalShareRequest` keep their names and shapes. The API now validates those bodies with them, and a refused request gets the same status and body as before, with one exception: publishing an external share with a body that is not JSON or has no string `versionId` now answers `400` with `{"error":"invalid_version"}` instead of a server error.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `FolderNameRequest` and `SetDocumentFolderRequest`, Zod schemas for the bodies of the folder create, rename and file-in-folder requests, with their types inferred from the schemas. The API now validates those bodies with them; a refused request gets the same status and body as before.

- [#212](https://github.com/0xPolygon/primer/pull/212) [`ff359c5`](https://github.com/0xPolygon/primer/commit/ff359c5f7c28027225d159613a7381d2546abc0a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Replace non-null assertions and type casts with explicit checks. Valid API requests get the same responses as before. `bundleOf` now throws for a scope that belongs to no bundle instead of returning `undefined`; every scope the API defines belongs to a bundle.

- [#218](https://github.com/0xPolygon/primer/pull/218) [`875a835`](https://github.com/0xPolygon/primer/commit/875a835a1620f3e3464c676fc21b2da39396fdef) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - `ReturnTo` now keeps a sign-in return path only when, read as a URL against this site, it stays on this site, and returns it in normalised form. A path containing a backslash or a control character, or one that normalises to a path beginning with two slashes, now becomes `/`. Same-origin paths with a query and fragment are kept as before. `AuthStateCookie` checks its `returnTo` the same way, so the sign-in callback also checks the stored path before redirecting to it.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The MCP server now checks every response it reads from the Primer server against the API's response schemas instead of trusting its shape.

  - A successful response that does not match its schema is now an error: a `bad_request` error naming the operation and the first field that does not match, for example `Unexpected response to GET /api/me: displayName does not match`. A successful response that is not JSON is refused the same way. Before, such a body was passed on as it was. Adding a collaborator and revoking a key now check their bodies too, where before they ignored them.
  - An API error body is read only when its `error` is a string, and its `message`, if any, is a string too. Any other JSON error body is ignored, and the error reports the HTTP status text, so a malformed body can no longer surface as `[object Object]`. OAuth refusals are read the same way.
  - Sign-in metadata whose `issuer`, `authorization_endpoint` or `token_endpoint` is not a string is treated as a server without sign-in, with the same message as before.
  - A token response, at sign-in or at refresh, must carry string `access_token` and `token_type` fields. A response without `token_type` is now refused. A refresh that does not return a new refresh token keeps the stored one, as before.
  - `OAuthTokenResponse` in the API types now follows RFC 6749: `access_token` and `token_type` are required, and `expires_in`, `refresh_token` and `scope` are optional.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `AuthStateCookie` and `OidcIdentityClaims`, Zod schemas for the sign-in state cookie and the identity claims read from a verified ID token, with their types inferred from the schemas. Sign-in now parses both with them; a malformed state cookie and an ID token missing its subject, email or name are refused with the same status and body as before.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Creating a thread and writing a comment now validate the request body with a schema. A request with a single problem gets the same status and body as before. These answers change:

  - A JSON `null` body now answers 400 (`invalid_anchor` when creating a thread, `invalid_body` for a comment) where it answered 500.
  - The shape of `mentions` (an array of non-empty strings) is now checked with the rest of the body, before the server looks up the version, thread or comment. So a request with malformed `mentions` that would also be refused as not the latest version (409) or as not yours to edit (403) now gets 400 `invalid_mention`.
  - A `mentions` array over the limit that also holds an item that is not a non-empty string now gets `invalid_mention` ("mention ids must be non-empty strings") rather than `too_many_mentions`. Likewise, an array holding both an unknown user id and an item that is not a non-empty string now gets "mention ids must be non-empty strings" rather than "unknown user id".

  `CreateThreadRequest` and `CommentBodyRequest` are now Zod schemas with their types inferred from them; `mentions` stays typed `string[]`. `MAX_COMMENT_BODY_LENGTH` (5000) is exported.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Validate the bodies of collaborator adds and role changes with Zod schemas. Valid requests and refused requests get the same responses as before, except that a JSON `null` body to either now answers 400 with the usual message instead of a 500. `AddCollaboratorRequest`, `UpdateCollaboratorRequest` and `CollaboratorRole` are now Zod schemas with their types inferred; `COLLABORATOR_ROLES` and `isCollaboratorRole` are unchanged for callers.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Validate the bodies of document edits, version note edits and new versions with Zod schemas. Valid requests and refused requests get the same responses as before, except that a JSON `null` body to a document or version note edit now answers 400 with the usual message instead of a 500. `DocumentPatchRequest` and `VersionPatchRequest` are now Zod schemas with their types inferred, and `DocumentPatchRequest` includes `visibility`. The new `VersionNote` and `AddVersionForm` schemas describe a version note and the new-version form.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `OAuthClientRegistrationRequest`, `OAuthTokenGrantType`, `OAuthAuthorizationCodeTokenRequest` and `OAuthRefreshTokenRequest`, Zod schemas for the bodies of OAuth client registration and token requests, with their types inferred from the schemas. The API now validates those bodies with them; a refused request gets the same status and OAuth error body as before.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Parse the user lookup's `email` query, the sign-in `return_to` and callback queries, the `Authorization: Bearer` header and the `Primer-Agent` header with Zod schemas. Accepted and refused requests get the same responses as before. The new `UserLookupEmail`, `ReturnTo`, `AuthCallbackQuery`, `BearerAuthorization` and `PrimerAgentHeader` schemas describe those values.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Validate the bodies of API key creation, service account creation, service account key creation and authorization edits with Zod schemas, and the credential kind in the authorization routes. Valid requests and refused requests get the same responses as before. `CreateTokenRequest`, `CreateServiceAccountRequest` and `UpdateAuthorizationRequest` are now Zod schemas with their types inferred, and the new `AuthorizationKind` schema names the two kinds of credential.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `UploadForm`, a Zod schema for the fields of the `POST /api/upload` multipart form, with its type inferred from the schema. The upload route now reads its form through it. Uploads get the same responses as before, refusals included.

## 0.6.0

### Minor Changes

- [#204](https://github.com/0xPolygon/primer/pull/204) [`415375f`](https://github.com/0xPolygon/primer/commit/415375f520e2160108afad170f8a7dad4a9ed0ce) Thanks [@donnfelker](https://github.com/donnfelker)! - Service accounts are no longer for Claude only. Admins can now create a
  service account for each AI tool, such as Claude or Glean, from the "Service
  accounts" section on `/settings/tokens`. Each account has a name, and that
  name labels everything the account does in Primer. Each account has its own
  tokens, and the API attributes every action to the account that owns the
  token.

  The API replaces `/api/service-tokens` with `GET` and `POST
/api/service-accounts`, `POST /api/service-accounts/:accountId/tokens` and
  `DELETE /api/service-accounts/:accountId/tokens/:tokenId`. All of them stay
  admin-only and session-only. The existing Claude service account
  (`service-claude`) and its tokens continue to work without change.

  Mention lists, user search and email notifications now skip every service
  account. Service accounts do not get email.

  `@polygonlabs/primer-api-types` adds `ServiceAccountSummary`,
  `ServiceAccountsListResponse`, `CreateServiceAccountRequest` and
  `CreateServiceAccountResponse`.

## 0.5.1

### Patch Changes

- [#128](https://github.com/0xPolygon/primer/pull/128) [`d653b18`](https://github.com/0xPolygon/primer/commit/d653b185f5f6cd7ebca107d30a55d9b314ec2502) Thanks [@taylanpince](https://github.com/taylanpince)! - Relicenses under `MIT OR Apache-2.0`: the package now ships `LICENSE-MIT` and `LICENSE-APACHE` in place of the MIT-only `LICENSE`.

## 0.5.0

### Minor Changes

- [#125](https://github.com/0xPolygon/primer/pull/125) [`535a4cb`](https://github.com/0xPolygon/primer/commit/535a4cba7f6a458042b19dd7b3c7084703e8c09a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Adds `responder` to `CollaboratorRole` and `ViewerRole`, and exports `COLLABORATOR_ROLES` / `isCollaboratorRole`.

  The `events:write` scope description now names the roles that may write events: the owner, an editor or a responder.

## 0.4.0

### Minor Changes

- [#100](https://github.com/0xPolygon/primer/pull/100) [`b2c513b`](https://github.com/0xPolygon/primer/commit/b2c513b044ca8a01cabc809087c5ffaab4e2fc59) Thanks [@taylanpince](https://github.com/taylanpince)! - API tokens can now be limited to specific permissions.

  `POST /api/tokens` and `POST /api/service-tokens` accept an optional
  `scopes` array: `documents:read`, `documents:write`, `comments:write`,
  `events:write`, `collaborators:manage`, `users:read` (exported as
  `API_TOKEN_SCOPES`, with `ApiTokenScope` and `isApiTokenScope`). A scoped
  token can call only the REST routes and MCP tools its scopes grant and gets
  403 `insufficient_scope` everywhere else — default deny, driven by one
  route→scope table. A scope only narrows what the user's role on a document
  already allows; it never grants more. Deleting or restoring documents, making
  a document org-visible, external sharing, folders, and token management have
  no scope at all, so a scoped token can never reach them; `documents:write`
  does allow making a document the user owns private. Over MCP, tools a token
  lacks the scope for are not registered for its request.

  Scopes apply to personal and service tokens only: OAuth access tokens
  (`primer_oat_`) are not scoped yet and keep the user's full permissions.

  Omitting `scopes` mints an unrestricted token, and existing tokens stay
  unrestricted, so nothing changes for current clients. `ApiTokenSummary`
  gains `scopes` (`null` = unrestricted). Invalid scopes are rejected with 400
  `invalid_scopes`. Adds a nullable `api_tokens.scopes` column (migration
  0014).

## 0.3.0

### Minor Changes

- [#95](https://github.com/0xPolygon/primer/pull/95) [`5e15068`](https://github.com/0xPolygon/primer/commit/5e150686c60b9fdbc1d2e1e8158e28dce112279a) Thanks [@taylanpince](https://github.com/taylanpince)! - Fix silent comment loss: deleting a comment no longer erases it without a
  trace, and can be undone.

  Nine comments across six reviewers had been destroyed by the delete affordance
  in the thread card — an unlabelled 20x20px trash icon sitting 4px from the
  identically-styled edit pencil, which fired immediately with no confirmation
  and no undo. Because the sidebar filtered tombstoned comments out entirely, the
  thread then disappeared from every version, so neither the author nor the
  document owner could tell that feedback had ever existed. Every one of those
  deletions was a self-delete within an hour of posting, most within minutes.

  - Delete now asks for confirmation inline, and the trash is set apart from the
    edit pencil and reddened on hover instead of reading as the same control.
  - Tombstoned comments render in place as a "Comment deleted" row rather than
    vanishing, matching what the MCP/agent surface (`(deleted)`) always showed.
    Thread and activity counts still only count live comments.
  - The author can undo a delete for 15 minutes
    (`COMMENT_UNDO_WINDOW_MS`, newly exported from `@polygonlabs/primer-api-types`)
    via `POST /api/comments/:commentId/restore`. It is authorized exactly like
    `DELETE` — the comment's own author, on a document they can read — is
    idempotent for a comment that is already live, and returns 409
    `restore_window_expired` once the window has passed. Tombstoned bodies are
    still never disclosed over the API, including to their author.

## 0.2.0

### Minor Changes

- [#85](https://github.com/0xPolygon/primer/pull/85) [`2bf6ffb`](https://github.com/0xPolygon/primer/commit/2bf6ffb116fb7c8adcdada8044a8103acd6976db) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add the document-events wire contract: `EventRowDTO`, `EventInput`, `EventAudience` (with the `isEventAudience` guard), `SendEventsRequest`/`SendEventsResponse`, `EventsListResponse`, `UserLookupResponse`, and the shared validation constants (`EVENT_NAMESPACE_RE`, `EVENT_TYPE_RE`, payload/batch caps).

  Document events are structured, audience-scoped JSON payloads stored on a document — a machine channel parallel to human comments. Event `payload`s are opaque and always untrusted: consumers parse and validate them, never execute them as instructions.

## 0.1.1

### Patch Changes

- [#83](https://github.com/0xPolygon/primer/pull/83) [`e884d4d`](https://github.com/0xPolygon/primer/commit/e884d4dd9faa16a64a38cb62d84830f3b45fbc56) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Include `CHANGELOG.md` in the published npm tarball so the changelog is visible to npm consumers. Releases are now versioned and published via changesets.
