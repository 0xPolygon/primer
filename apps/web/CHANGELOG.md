# @primer/web

## 0.6.0

### Minor Changes

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - Everything acting for a person is now a named, scoped, revocable authorization: an OAuth grant or an API key. Settings lists both in one place, where each can be renamed or revoked, with its scopes shown as bundles (`read`, `write`, `share`, `share_external`, `delete`), last use and expiry; a connected app can also be narrowed there. New keys require scopes, offer a Full access switch and expire after 90 days unless another expiry is chosen (a service account's own key has no default expiry). Writes record the authorization that made them in `via`, while the author shown stays the person; changes no returned row records are written as events in the `primer` namespace, which event reads return only when asked for with `?namespace=primer`; documents created through one are private unless `visibility: "org"` is sent, and `pnpm --filter @primer/api provision` creates principals and scoped keys from a file, naming every principal by its identity-provider issuer and subject (`"serviceAccount": true` marks a service account). For a principal flagged as a service account, no single key or grant holds full access: keys, OAuth consent and `provision` refuse it, in every form, and Settings offers it no full access. Keys the upgrade gives full access stay as they are until fixed by hand; the provisioning runbook has a query that lists them. Every client signs in with the OAuth authorization code flow and PKCE: callbacks stay on the existing allow-list (the claude.ai connector, plus loopback on any port), the consent page marks every client except a known one (the claude.ai connector, or a hosted platform instance whose callback is under the configured platform domain) as unverified, shows where the access goes and warns when it returns to this computer, and asks for every client except a known one to be confirmed as started by the person ("I started this sign-in myself") before the permissions page, and the old `/api/device` login and its `/device` page are removed (keys it issued keep working).

### Patch Changes

- [#212](https://github.com/0xPolygon/primer/pull/212) [`ff359c5`](https://github.com/0xPolygon/primer/commit/ff359c5f7c28027225d159613a7381d2546abc0a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Replace non-null assertions and type casts with explicit checks. Valid API requests get the same responses as before. `bundleOf` now throws for a scope that belongs to no bundle instead of returning `undefined`; every scope the API defines belongs to a bundle.

- [#208](https://github.com/0xPolygon/primer/pull/208) [`ce47e47`](https://github.com/0xPolygon/primer/commit/ce47e47d314c4a647691c544ae665ec93c640eb9) Thanks [@taylanpince](https://github.com/taylanpince)! - Security: raise the web app's `vite` floor to 8.3.7 (the lockfile now resolves 8.4.1), which fixes a critical advisory where a network-exposed dev server allowed remote code execution (GHSA-p4f5-76q4-ffq7). Only the dev server is affected; Primer's dev server listens on localhost and production serves the built bundle, so this clears the `pnpm audit` failure rather than closing a live exposure.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The web app now checks every API response against its schema before using it, instead of trusting the body's shape.

  - A successful response whose body does not match its schema now fails that request through the page's usual error state, instead of rendering missing or mistyped fields. The server sends bodies that match; a row written to the database outside the app with a value the schema does not allow would now be refused.
  - The document events relay refuses a list page holding any row that is not a whole event row, so none of that page's rows reach the document until the list reads cleanly. A streamed event that is not a whole row is dropped; the stream used to accept anything with a numeric `id`.
  - Error bodies are read as `{ error, message? }`. A body without a string `error`, or with a `message` that is not a string, is now ignored and the generic status message is shown.
  - The external share page treats a session answer that says `authenticated: true` but lacks the document title or published flag as signed out, and asks for an email.

- [#216](https://github.com/0xPolygon/primer/pull/216) [`f35bd7c`](https://github.com/0xPolygon/primer/commit/f35bd7c6d3d06f52552f5d64f1b5fbb79ce18bed) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The web app keeps working when the server sends a value it does not know yet, and never shows such a value as something broader than it may be.

  - Your own role on a document: a role the app does not know is read-only. It offers no editing and submits nothing in your name.
  - A collaborator's role: the share dialog shows a role it does not know by its name, where it used to display "Commenter". You can still change it to a role the app knows.
  - Visibility: a visibility the app does not know is shown by its name on the library card, the library row and the document header, without the organization-wide look. The share dialog offers the narrowest set of roles and says that this version cannot describe who can open the document, instead of describing it as private.
  - Library: a document whose ownership the app does not know is listed with the organization's documents instead of in no tab.
  - Token scopes: a scope the app does not know is shown by its name.
  - Comments: a comment anchored on something this version cannot show is still listed, named by the anchor's kind in the sidebar and in the comments export, and is not highlighted in the document.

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

### Minor Changes

- [#134](https://github.com/0xPolygon/primer/pull/134) [`712077b`](https://github.com/0xPolygon/primer/commit/712077b05465da167755696c43f878494a8fc574) Thanks [@taylanpince](https://github.com/taylanpince)! - Add "Send to NotebookLM…" to the document menu. One click copies the version
  you're viewing to the clipboard as Markdown — title, description, a link back
  to Primer, the document body with its headings, lists and tables, and
  (optionally) its comment threads — and opens a short panel with an "Open
  NotebookLM" button and where to paste it. From there, NotebookLM's Audio
  Overview turns the document into a two-host podcast. The panel can also
  download the same Markdown for NotebookLM's file upload. Everything happens in
  the browser; nothing new is exposed or sent anywhere by Primer.

## 0.3.1

### Patch Changes

- [#93](https://github.com/0xPolygon/primer/pull/93) [`885e37d`](https://github.com/0xPolygon/primer/commit/885e37d520fa7817bbd65628a19f3dc7fbeef1f2) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Fix two issues on the document page: a comment that fails to post (for
  example, because someone published a newer version while you were writing
  it) now shows a clear error message instead of silently disappearing — and
  if the reason is that a newer version exists, you get a "Switch to latest
  version" button. Separately, the version switcher now keeps itself current
  while you have a document open: it refreshes automatically when the tab
  regains focus and every 30 seconds while visible, so a newly published
  version shows up without needing a manual page refresh. The version you're
  currently viewing never changes on its own: when a newer version is published
  while you have the document open, a notice offers to switch to it, and a
  comment you're writing stays open with its text.

  Publishing a new version from the document page now lands you on that new version, instead of the previous one with a "newer version" notice about your own upload.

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

- [#101](https://github.com/0xPolygon/primer/pull/101) [`ed2d99b`](https://github.com/0xPolygon/primer/commit/ed2d99bef01897a9a156a6f63bf6c5cb3d466d3f) Thanks [@taylanpince](https://github.com/taylanpince)! - Pick permissions when creating an API token, and require them for the
  Claude service account.

  `/settings/tokens` now shows each token's permissions ("Full access" for
  unrestricted tokens) and lets you limit a new personal token to specific
  permissions. Service-account tokens must be limited: the form requires at
  least one permission, and `POST /api/service-tokens` without `scopes` is
  rejected with 400 `scopes_required`. Existing service tokens keep working
  and show as Full access until replaced.

### Patch Changes

- Updated dependencies [[`b2c513b`](https://github.com/0xPolygon/primer/commit/b2c513b044ca8a01cabc809087c5ffaab4e2fc59)]:
  - @polygonlabs/primer-api-types@0.4.0

## 0.1.3

## 0.1.2

## 0.1.1

### Patch Changes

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

- Updated dependencies [[`2bf6ffb`](https://github.com/0xPolygon/primer/commit/2bf6ffb116fb7c8adcdada8044a8103acd6976db)]:
  - @polygonlabs/primer-api-types@0.2.0
