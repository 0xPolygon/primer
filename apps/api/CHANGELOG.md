# @primer/api

## 0.6.0

### Minor Changes

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - A deployment can name one hosted agent platform with `OAUTH_PLATFORM_DOMAIN`, `OAUTH_PLATFORM_NAME` and `OAUTH_PLATFORM_CALLBACK_PATH` (all unset: off, as before). Its instances register their own `https` callback, exactly the callback path on a host one label under the domain, and a client whose only callback is one of these gets the single consent page under the configured name and the instance's host. Settings lists a hosted instance's grant by its host, so two instances' grants can be told apart. The claude.ai connector, loopback callbacks and the two-step consent for unverified clients are unchanged.

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - Everything acting for a person is now a named, scoped, revocable authorization: an OAuth grant or an API key. Settings lists both in one place, where each can be renamed or revoked, with its scopes shown as bundles (`read`, `write`, `share`, `share_external`, `delete`), last use and expiry; a connected app can also be narrowed there. New keys require scopes, offer a Full access switch and expire after 90 days unless another expiry is chosen (a service account's own key has no default expiry). Writes record the authorization that made them in `via`, while the author shown stays the person; changes no returned row records are written as events in the `primer` namespace, which event reads return only when asked for with `?namespace=primer`; documents created through one are private unless `visibility: "org"` is sent, and `pnpm --filter @primer/api provision` creates principals and scoped keys from a file, naming every principal by its identity-provider issuer and subject (`"serviceAccount": true` marks a service account). For a principal flagged as a service account, no single key or grant holds full access: keys, OAuth consent and `provision` refuse it, in every form, and Settings offers it no full access. Keys the upgrade gives full access stay as they are until fixed by hand; the provisioning runbook has a query that lists them. Every client signs in with the OAuth authorization code flow and PKCE: callbacks stay on the existing allow-list (the claude.ai connector, plus loopback on any port), the consent page marks every client except a known one (the claude.ai connector, or a hosted platform instance whose callback is under the configured platform domain) as unverified, shows where the access goes and warns when it returns to this computer, and asks for every client except a known one to be confirmed as started by the person ("I started this sign-in myself") before the permissions page, and the old `/api/device` login and its `/device` page are removed (keys it issued keep working).

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - A sign-in can flag a principal as a service account from a claim in the identity provider's ID token. `SERVICE_ACCOUNT_CLAIM` names the claim and `SERVICE_ACCOUNT_CLAIM_VALUE` the value that marks one: set both or neither, because one without the other (or either empty) stops the API from starting. The match is exact: a string equal to the value, or a list that holds it. The claim only sets the flag; signing in without it never clears it, and with neither setting nobody is flagged at sign-in. `OKTA_EXTRA_SCOPES` adds scopes, separated by spaces, to the `openid profile email` requested at sign-in, for providers that send the claim only when a scope such as `groups` is requested. A flagged principal can't create a key or approve access with full access.

### Patch Changes

- [#215](https://github.com/0xPolygon/primer/pull/215) [`34cd48f`](https://github.com/0xPolygon/primer/commit/34cd48fae2af130f7c7e745cd9215050f9904f92) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Sign-in recovers on its own after the identity provider's discovery document was briefly unreachable.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Validate document event requests with Zod schemas; a refused request gets the same status and message as before.

  - `@polygonlabs/primer-api-types` adds `SendEventsRequest` and `EventInput` as Zod schemas, with their types now inferred from them, and schemas for the events list and stream query parameters (`EventIdCursor`, `EventNamespaceFilter`, `EventTypeFilter`, `EventsPageLimit`). The `EventInput` type now also admits `versionId: null`, which the server has always accepted as "no version". The event limits (`MAX_EVENTS_PER_BATCH`, `MAX_EVENT_PAYLOAD_BYTES` and the rest) keep their names and values.
  - The events API checks the batch body and the `since`, `namespace`, `type` and `limit` parameters through those schemas.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `RequestExternalCodeRequest`, `VerifyExternalCodeRequest`, `AddExternalRecipientRequest` and `PublishExternalShareRequest`, Zod schemas for the bodies of the external share requests, with their types inferred from the schemas. `AddExternalRecipientRequest` and `PublishExternalShareRequest` keep their names and shapes. The API now validates those bodies with them, and a refused request gets the same status and body as before, with one exception: publishing an external share with a body that is not JSON or has no string `versionId` now answers `400` with `{"error":"invalid_version"}` instead of a server error.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add `FolderNameRequest` and `SetDocumentFolderRequest`, Zod schemas for the bodies of the folder create, rename and file-in-folder requests, with their types inferred from the schemas. The API now validates those bodies with them; a refused request gets the same status and body as before.

- [#212](https://github.com/0xPolygon/primer/pull/212) [`ff359c5`](https://github.com/0xPolygon/primer/commit/ff359c5f7c28027225d159613a7381d2546abc0a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Replace non-null assertions and type casts with explicit checks. Valid API requests get the same responses as before. `bundleOf` now throws for a scope that belongs to no bundle instead of returning `undefined`; every scope the API defines belongs to a bundle.

- [#218](https://github.com/0xPolygon/primer/pull/218) [`875a835`](https://github.com/0xPolygon/primer/commit/875a835a1620f3e3464c676fc21b2da39396fdef) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - `ReturnTo` now keeps a sign-in return path only when, read as a URL against this site, it stays on this site, and returns it in normalised form. A path containing a backslash or a control character, or one that normalises to a path beginning with two slashes, now becomes `/`. Same-origin paths with a query and fragment are kept as before. `AuthStateCookie` checks its `returnTo` the same way, so the sign-in callback also checks the stored path before redirecting to it.

- [#215](https://github.com/0xPolygon/primer/pull/215) [`34cd48f`](https://github.com/0xPolygon/primer/commit/34cd48fae2af130f7c7e745cd9215050f9904f92) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Sign-in now also checks the signature of the identity provider's ID token against the keys the provider publishes.

- [#214](https://github.com/0xPolygon/primer/pull/214) [`2b6f66b`](https://github.com/0xPolygon/primer/commit/2b6f66bbadee28ba0e4412508981c45c7396bb41) Thanks [@taylanpince](https://github.com/taylanpince)! - Fix pagination in the MCP tools `primer_list_documents`, `primer_find_document` and `primer_get_all_comments`. The cursor's creation time was read into a JavaScript `Date`, which keeps milliseconds while the database keeps microseconds. As a result, rows created in the same millisecond as the cursor were skipped: the next page came back short or empty. The comparison now happens in the database at full precision.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - `provision ensure` now checks its spec file against one schema of the documented shape before doing anything, and refuses a spec that does not match with the same messages as before, in the same order. Three undocumented coercions are gone, and each is now refused with its field's message: a key given as a falsy non-object value (such as `0` or `false`) is no longer read as "no key", a non-text `label` is no longer converted to text, and a numeric `expiresAt` is no longer read as a timestamp. A spec that is `null`, or has no `principal`, now gets "principal needs email and name" instead of a JavaScript type error.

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

- Updated dependencies [[`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`ff359c5`](https://github.com/0xPolygon/primer/commit/ff359c5f7c28027225d159613a7381d2546abc0a), [`875a835`](https://github.com/0xPolygon/primer/commit/875a835a1620f3e3464c676fc21b2da39396fdef), [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`f35bd7c`](https://github.com/0xPolygon/primer/commit/f35bd7c6d3d06f52552f5d64f1b5fbb79ce18bed), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe), [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe)]:
  - @polygonlabs/primer-api-types@0.7.0

## 0.5.0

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

- [#205](https://github.com/0xPolygon/primer/pull/205) [`e507ce6`](https://github.com/0xPolygon/primer/commit/e507ce6453f36f0c0542781880235ec17526073e) Thanks [@ScreamingHawk](https://github.com/ScreamingHawk)! - The remote MCP endpoint has a new tool, `primer_create_thread`, that starts a
  comment thread on the latest version of a document. The comment is anchored
  on a quote that must appear exactly once in the page text; a quote that is
  missing or repeated is refused. Scoped API tokens need `comments:write`.

### Patch Changes

- [#204](https://github.com/0xPolygon/primer/pull/204) [`415375f`](https://github.com/0xPolygon/primer/commit/415375f520e2160108afad170f8a7dad4a9ed0ce) Thanks [@donnfelker](https://github.com/donnfelker)! - Security: clear the `pnpm audit` advisories in three dependencies. The web app now uses `react-router-dom` 7.18.7, which fixes six React Router advisories, for example a ReDoS in `matchPath` and an open redirect in `redirect()`. A new override sets `cross-spawn` 7 to 7.1.1 or later, which fixes three command-injection advisories on Windows. Primer does not use the code path that spawns processes. A new override sets `semver` 7 to 7.8.6 or later, which fixes a ReDoS in range parsing.

- Updated dependencies [[`415375f`](https://github.com/0xPolygon/primer/commit/415375f520e2160108afad170f8a7dad4a9ed0ce)]:
  - @polygonlabs/primer-api-types@0.6.0

## 0.4.1

### Patch Changes

- [#191](https://github.com/0xPolygon/primer/pull/191) [`3030bb2`](https://github.com/0xPolygon/primer/commit/3030bb2101e1a06a6a729135b33f96a461cacb96) Thanks [@taylanpince](https://github.com/taylanpince)! - Uploaded pages now stay sandboxed when opened on their own. The artifact
  content response carries a CSP `sandbox` directive matching the viewer's
  iframe, so opening a page full screen or from a pasted link no longer runs its
  scripts on Primer's origin. A page can also no longer ask Primer to open one of
  Primer's own URLs.

## 0.4.0

### Patch Changes

- [#135](https://github.com/0xPolygon/primer/pull/135) [`17c841c`](https://github.com/0xPolygon/primer/commit/17c841c66bcb55a326567b689e27bf67da228b30) Thanks [@taylanpince](https://github.com/taylanpince)! - Fix a remote code execution in Markdown uploads. gray-matter selected its parse
  engine from the front-matter fence language and its built-in JavaScript engine
  ran the block through `eval()`, so an uploaded `.md` beginning with `---js`
  executed arbitrary code with the API process's privileges at upload time.
  Markdown front-matter is now parsed with the JavaScript engine disabled; YAML
  and JSON front-matter are unchanged.

- [#133](https://github.com/0xPolygon/primer/pull/133) [`07ef829`](https://github.com/0xPolygon/primer/commit/07ef8296a33cb115bb78ede31cfb9a50f9843553) Thanks [@taylanpince](https://github.com/taylanpince)! - Security: clear the moderate and low npm audit advisories affecting the API service by raising the `hono` override floor to 4.13.16 (`mount()` middleware bypass, RegExpRouter skipping wildcard middleware, `csrf()` not checking `text/ping` requests, `validator('form')` skipping multipart bodies with extra parameters, `css` helper HTML injection) and the `@hono/node-server` floor to 2.1.6 (process crash on `ECONNRESET` during a WebSocket upgrade, backslash treated as a path separator behind a reverse proxy). Also removes the expired `body-parser` exemption from the 14-day release-age gate.

## 0.3.1

### Patch Changes

- Updated dependencies [[`d653b18`](https://github.com/0xPolygon/primer/commit/d653b185f5f6cd7ebca107d30a55d9b314ec2502)]:
  - @polygonlabs/primer-api-types@0.5.1

## 0.3.0

### Minor Changes

- [#125](https://github.com/0xPolygon/primer/pull/125) [`535a4cb`](https://github.com/0xPolygon/primer/commit/535a4cba7f6a458042b19dd7b3c7084703e8c09a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Adds a `responder` collaborator role that can read, comment and submit document events but cannot publish versions or rename; commenters can no longer submit events.

  Commenters keep reading `collaborators`- and `artifact`-audience events. Events never grant or change permissions: roles change only through the collaborators API, by the document owner.

  Event namespace validation messages now use a neutral example namespace (`example`, `example/telemetry`, `example/*`) in their hints.

  On a document page, a viewer whose role cannot write events (a commenter, or an org reader who is not a collaborator) is no longer asked to consent to a submission the server would refuse: the page answers the document's request with "You can view this document but can't respond to it."

  An open event stream now re-checks the reader's access while it is open: a removed collaborator's open stream stops receiving rows (and closes when they can no longer read the document), and a deleted document's open streams close.

### Patch Changes

- Updated dependencies [[`535a4cb`](https://github.com/0xPolygon/primer/commit/535a4cba7f6a458042b19dd7b3c7084703e8c09a)]:
  - @polygonlabs/primer-api-types@0.5.0

## 0.2.0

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

- [#101](https://github.com/0xPolygon/primer/pull/101) [`ed2d99b`](https://github.com/0xPolygon/primer/commit/ed2d99bef01897a9a156a6f63bf6c5cb3d466d3f) Thanks [@taylanpince](https://github.com/taylanpince)! - Pick permissions when creating an API token, and require them for the
  Claude service account.

  `/settings/tokens` now shows each token's permissions ("Full access" for
  unrestricted tokens) and lets you limit a new personal token to specific
  permissions. Service-account tokens must be limited: the form requires at
  least one permission, and `POST /api/service-tokens` without `scopes` is
  rejected with 400 `scopes_required`. Existing service tokens keep working
  and show as Full access until replaced.

### Patch Changes

- [#99](https://github.com/0xPolygon/primer/pull/99) [`1b375bd`](https://github.com/0xPolygon/primer/commit/1b375bd3cc2aa964ba733e81e4235342cb8efe57) Thanks [@taylanpince](https://github.com/taylanpince)! - Credential-management routes now require a signed-in browser session and
  refuse API-token (bearer) auth with 403 `session_required`:
  `POST /api/tokens`, all of `/api/service-tokens`, `POST /api/device/approve`,
  `POST /api/device/deny`, and `GET /api/admin/stats`.

  Before this, any bearer — including the Claude service token — could mint a
  never-expiring sibling token and read its plaintext back, or approve a device
  login started by someone else and hand them a 90-day token. Agents hold
  bearers whose requests can be steered by untrusted content, so neither path
  may be reachable with one. Listing and revoking your own tokens stays
  bearer-callable; the local MCP server's `primer_logout` relies on revoke.

- Updated dependencies [[`b2c513b`](https://github.com/0xPolygon/primer/commit/b2c513b044ca8a01cabc809087c5ffaab4e2fc59)]:
  - @polygonlabs/primer-api-types@0.4.0

## 0.1.3

### Patch Changes

- [#122](https://github.com/0xPolygon/primer/pull/122) [`3badb0c`](https://github.com/0xPolygon/primer/commit/3badb0c7bfd3f6099c71687600019e747b4e1523) Thanks [@ScreamingHawk](https://github.com/ScreamingHawk)! - Clear pnpm audit: bump @modelcontextprotocol/sdk to 1.32.1 (four high advisories), @hono/node-server to the patched 2.x line, raise the body-parser and fast-uri override floors, and refresh in-range transitive pins (proxy-addr, zod, markdown-it, undici, body-parser) out of their vulnerable versions.

- [#121](https://github.com/0xPolygon/primer/pull/121) [`8525424`](https://github.com/0xPolygon/primer/commit/852542420f616ce6de1f83090298143eb246defa) Thanks [@ScreamingHawk](https://github.com/ScreamingHawk)! - Fix a race where a device poll that lost the mint race could get slow_down instead of invalid_grant, telling the client to keep polling a consumed grant.

## 0.1.2

### Patch Changes

- [#119](https://github.com/0xPolygon/primer/pull/119) [`c86f7af`](https://github.com/0xPolygon/primer/commit/c86f7af17ed287e564e8466ddcaf74c7dad4d233) Thanks [@ScreamingHawk](https://github.com/ScreamingHawk)! - Bump the vendored mermaid bundle from 11.4.1 to 12.3.0. Since v12.0.0 ELK is bundled and is the default flowchart layout, replacing dagre's wide and flat layouts with crossing edges. Matches what mermaid.live renders with.

## 0.1.1

### Patch Changes

- [#91](https://github.com/0xPolygon/primer/pull/91) [`c5b99b4`](https://github.com/0xPolygon/primer/commit/c5b99b49ddcc87fe14cc86b9fdf00bebfb20ecfe) Thanks [@taylanpince](https://github.com/taylanpince)! - Security: clear npm audit advisories affecting the API service. Bumps `hono`
  to 4.12.34 (CORS ReDoS, `memo()` SSR bleed, language-middleware DoS, proxy
  header leak), `sanitize-html` to 2.17.7 (URI-scheme + SVG SMIL XSS,
  mutation-XSS), and `@hono/node-server` to 2.0.10 (serve-static path traversal,
  memory-leak DoS). Adds `pnpm` overrides pinning patched transitive copies
  pulled via `@modelcontextprotocol/sdk`: `fast-uri` 3.1.6 (SSRF + host
  confusion, 4 highs), `hono` 4.12.34, `@hono/node-server@1` 1.19.15, and
  `body-parser` 2.3.0.

  `qs` (2 moderate: array-limit bypass, isBuffer DoS; patched in 6.16.0) is
  deferred until 6.16.0 clears the repo's 14-day `minimumReleaseAge` gate
  (~2026-09-12).

- [#114](https://github.com/0xPolygon/primer/pull/114) [`49d08ff`](https://github.com/0xPolygon/primer/commit/49d08ff5e44a3f1aaecf6c708e7b173949d457f5) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The GCS storage backend honours `STORAGE_EMULATOR_HOST`, so the image can run against a local GCS emulator. When it is set, requests go to the emulator and no access token is fetched from the GKE metadata server. It is meant for tests only; deployments leave it unset.

- [#109](https://github.com/0xPolygon/primer/pull/109) [`e0ee8e0`](https://github.com/0xPolygon/primer/commit/e0ee8e07d277f1c6198c5e720eed3844d174fb8b) Thanks [@taylanpince](https://github.com/taylanpince)! - Add a Google Cloud Storage backend for document storage, so Primer can run
  stateless on GKE. Set `STORAGE_BACKEND=gcs` and `GCS_BUCKET`; the default stays
  the filesystem (`STORAGE_ROOT`), so local dev is unchanged.

  It talks to the GCS JSON API over `fetch` and authenticates with Workload
  Identity tokens from the GKE metadata server, so it adds no dependencies and
  the pod holds no key file. Object names are the existing storage keys, so a
  copy of the filesystem root into the bucket is a valid migration. A missing
  object rejects with `ENOENT` like the filesystem backend; deleting one is a
  no-op.

- [#97](https://github.com/0xPolygon/primer/pull/97) [`99c994d`](https://github.com/0xPolygon/primer/commit/99c994dc8fbfc1ecc3305c06d275e903ac1d4788) Thanks [@taylanpince](https://github.com/taylanpince)! - Security: clear the `js-yaml` high advisory GHSA-2883-xcg3-v3hh
  (`maxTotalMergeKeys` does not limit CPU use for empty merge sources —
  quadratic-complexity CPU DoS via YAML merge keys). Raises the per-major
  transitive overrides in `pnpm-workspace.yaml` from `^3.15.1` to `^3.15.2` and
  from `^4.3.1` to `^4.3.2`.

  The existing `^` ranges already admitted the patched releases, but the lockfile
  stayed on 3.15.1 / 4.3.1: both patches were published 2026-08-26 and were still
  inside the repo's 14-day `minimumReleaseAge` gate when the lockfile was last
  resolved. They have now cleared it, so no gate bypass is needed and
  `minimumReleaseAgeExclude` stays empty. The floors are pinned explicitly so a
  future re-resolve cannot silently drop back to a vulnerable version.

  Exposure was dev-tooling only — the vulnerable paths ran through
  `@changesets/cli` on both majors (`read-yaml-file` on 3.x, `@changesets/parse`
  on 4.x), never the API or web runtime. The two first-party consumers behind
  these overrides, `gray-matter` (api) and `react-diff-viewer-continued` (web),
  parse only first-party content.

  `qs` `^6.16.0` (2 moderate) remains deferred and is tracked separately; it does
  not trip `--audit-level=high`.

- [#110](https://github.com/0xPolygon/primer/pull/110) [`107d329`](https://github.com/0xPolygon/primer/commit/107d329930d1a917b0e61711399e0739733da397) Thanks [@taylanpince](https://github.com/taylanpince)! - Add `GET /api/ready`, a readiness probe that checks the database (`select 1`,
  2s timeout) and returns 503 `database_unavailable` when it can't reach it.
  `/api/health` stays a cheap liveness check. Both are unauthenticated.

  On Railway, `/api/health` kept reporting ok after the database password was
  rotated, while every real request failed. Kubernetes now routes traffic only to
  pods that can reach the database.

- [#114](https://github.com/0xPolygon/primer/pull/114) [`49d08ff`](https://github.com/0xPolygon/primer/commit/49d08ff5e44a3f1aaecf6c708e7b173949d457f5) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Ship Primer as a versioned container image. Every release of `@primer/api` now builds a multi-architecture image tagged with the release version; the API serves the built web app from the same image and runs pending database migrations on start.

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

- Updated dependencies [[`5e15068`](https://github.com/0xPolygon/primer/commit/5e150686c60b9fdbc1d2e1e8158e28dce112279a)]:
  - @polygonlabs/primer-api-types@0.3.0

## 0.1.0

### Minor Changes

- [#85](https://github.com/0xPolygon/primer/pull/85) [`2bf6ffb`](https://github.com/0xPolygon/primer/commit/2bf6ffb116fb7c8adcdada8044a8103acd6976db) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Structured document events with a consent-gated artifact write path ([#78](https://github.com/0xPolygon/primer/issues/78)).

  - New `events` table and REST surface: `POST /api/documents/:id/events` (atomic batches, required per-event `audience`, 256 KB payload cap, namespace/type validation), token-paginated `GET …/events`, and `GET …/events/stream` (SSE with per-row `id:`, `Last-Event-ID`/`since` resume, keepalive comments) — all scoped per-row by `audience` (`author` / `collaborators` / `artifact`).
  - Companion consent gate: artifact-originated `primer:submit-events` is relayed only from within the same trusted event dispatch that carried the user gesture, with one consumable activation per physical interaction (a tap or keystroke's whole event burst shares one authorization); acks return as `primer:submit-result`.
  - First-submission grant: the first submission by an artifact version on a document opens a Primer-owned prompt disclosing the event count, namespaces, and each audience with its plain-language meaning (who will see the data); grants persist per viewer, document, and artifact version, and re-prompt on republish or audience escalation.
  - Companion read relay: the parent page hydrates the list, holds an SSE subscription, and forwards `artifact`-audience rows verbatim into the iframe as coalesced `primer:events` batches, re-hydrating in full on reconnect and visibility regain so no row is ever silently skipped.
  - User lookup (`GET /api/users/lookup?email=`) resolving an email to the canonical user id.
  - MCP tools `primer_get_events` / `primer_send_events` on the remote MCP surface.

### Patch Changes

- [#85](https://github.com/0xPolygon/primer/pull/85) [`2bf6ffb`](https://github.com/0xPolygon/primer/commit/2bf6ffb116fb7c8adcdada8044a8103acd6976db) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Dev-only multi-user mock auth: `AUTH_MODE=mock` sessions can now pick which mock persona a browser acts as via `GET /auth/mock` (picker page, or `?user=` to set directly; per-browser cookie), and a second persona — `mock-user-2` / Mock Reviewer — is seeded alongside the existing mock user. Registered strictly inside the existing dev gate (never in production, never under `AUTH_MODE=okta`). Enables two browsers to hold sessions as different collaborators at once — required to exercise the live multi-party events relay locally. README gains a "Local dev: the events loop end-to-end" walkthrough.

- Updated dependencies [[`2bf6ffb`](https://github.com/0xPolygon/primer/commit/2bf6ffb116fb7c8adcdada8044a8103acd6976db)]:
  - @polygonlabs/primer-api-types@0.2.0
