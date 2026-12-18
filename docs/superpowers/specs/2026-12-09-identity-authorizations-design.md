# Identity as authorizations: design

Status: rev 7. The code in #200 is built from this document. The PRs stacked above #200 stay unchanged until it lands.

Rev 7: Principle 1 names its one exception, a flagged `users.is_service_account` row that has not moved to the
identity provider yet (D11), and D1 allows that flag as a fact about a principal; D11: existing flagged accounts move
one at a time, the admin service-account routes stay until the last flagged row that cannot sign in is removed and
refuse full access in every form, a sign-in that carries the configured service-account claim flags the principal, and
the full-access keys the cutover gives existing accounts are listed and fixed by hand after the migration; D12: a
principal is named by its identity-provider issuer and subject, one named as a service account is flagged, and
`provision` refuses full access for a service principal in every form.

Rev 6: creating a thread, replying and resolving are record events, and a write that changes nothing records nothing
(D7); `/oauth/revoke` ends a login's access tokens with it (D4); `provision` names only principals it created (D12);
statements that contradicted each other are reconciled.

Rev 5: callbacks stay on the existing allow-list (the claude.ai connector, plus loopback); client registration is kept
only in that form, and client ID metadata documents are the planned path (D13); an unverified client (every client
except a known one: the claude.ai connector, or a hosted platform instance per D13) takes two approvals (D3).

Rev 4: one way in: every client signs in with the authorization code flow and PKCE, clients register themselves, and
the device grant and the old device login are removed (D13).

Rev 3: connectors and old device logins map to the default bundle, with no end date (Cutover); no fixed lifetime
anywhere, and sessions keep their cookie while they slide (D6); SCIM deprovisioning is the next change (D14); every
record event, its payload and audience are listed (D7); filing in a folder is personal and not recorded.

## Intent

Primer cannot know what kind of program holds a credential. It knows two things: who approved the credential, and what
the credential allows. Identity therefore stays with accountable **principals**: people, and service accounts, which sign in through
the identity provider once they have moved to it (D11). Anything that acts for a principal is an **authorization**: an
OAuth grant or an API key that is named, scoped, listable and revocable. MCP connectors, CLIs, scripts and agent platforms are all
authorizations. The server enforces the principal's live access narrowed by the authorization's scopes, and every change
records which authorization made it.

## Principles

1. Principals are people and service accounts, and every principal can sign in through the deployment's identity
   provider. The one exception is a row flagged `users.is_service_account` that has not moved to the identity
   provider yet (D11): it cannot sign in. When the last such row has moved, no principal exists that cannot sign in.
2. Each deployment trusts one OIDC issuer. There is no proxy sign-in.
3. Delegation is an authorization, not an identity. Every new authorization's scopes were chosen by a person in a
   session.
4. The write record stores facts only: a session, or which authorization, plus the agent label as asserted. It stores no
   verdict about what kind of actor made the change.
5. Primer's own events live in a namespace only the server writes.

## Decisions

### D1. No agent rows
No agent users and no `via_user_id`. Everything that acts for a principal is an authorization. A principal that is a service account is marked `users.is_service_account` (D11): a fact about the principal, not about who made a change.

### D2. Scopes
Five consent scopes, each a bundle of fine route scopes. The route table is an allow-list: a route that is not
classified is refused to every bearer.

| Scope | Covers |
|---|---|
| `read` | documents, versions, comments, events and streams, people, user lookup |
| `write` | create (including the live or immutable choice), versions, comments, replies, resolving threads, events, status, folders |
| `share` | collaborators; making a document org-visible, at creation or later |
| `share_external` | every external-share route |
| `delete` | delete and restore (restoring a document with an external share also needs `share_external`) |

Session-only, for every bearer: creating, listing and changing keys and grants; OAuth consent; admin.
A bearer may still revoke itself (logout).

A stored scope list that is empty or contains nothing recognised is refused, never read as access.

### D3. Consent
- The consent page shows every scope, whatever the client requested. `read`, `write` and `share` are ticked;
  `share_external` and `delete` are unticked. A "Full access" switch ticks all five.
- The person names the grant; the field is pre-filled from the client name.
- The consent transaction is single-use, bound to the session, and fixes the client, redirect URI, PKCE challenge,
  resource and the scopes offered.
- An unverified client (every client except a known one: the claude.ai connector on its own callback, or a hosted
  platform instance per D13; so every loopback client and the stdio MCP server) takes two separate approvals. Step 1 shows the client name marked unverified, the callback
  host, the loopback warning and the signed-in account, with an unticked "I started this sign-in myself" box; Continue
  stays disabled until it is ticked, and the server refuses a continue without it. Step 2 is the scopes page with
  Allow. The step-1 confirmation is recorded on the consent transaction, and step 2 is refused for a transaction
  without it. A known client keeps the single scopes page.
- Consent never changes a grant in place: approving a different set replaces the grant. The one change in place is
  narrowing in Settings; nothing widens a grant except consent. Settings can also revoke it.
- A refresh never widens a grant.

### D4. Authorizations are records
- Keys and grants are listed together in settings with their label, scopes, key prefix, created, last used and expiry.
  Each can be renamed or revoked.
- Revoking a grant revokes all of its tokens and closes its streams.
- `/oauth/revoke` revokes the one login (its refresh family and the access tokens issued to it), not the whole grant. Revoking a whole grant is a settings
  action. Replaying a rotated refresh token revokes the whole grant.

### D5. Every new credential is chosen
- Creating a key requires scopes, through the API as well as the form. A request without `scopes` is refused.
- A new key gets a default expiry of 90 days. The person can choose another expiry, or none, when creating it.
  A service account's key keeps today's default, no expiry unless one is given, whether an admin makes it or the account
  makes it for itself in a session (D11).

### D6. Lifetimes
Once someone has signed in or approved a grant, their access stays for as long as they use it. Sessions and grants
have no fixed lifetime, and there is no interim cap:
- Browser sessions slide, as today: 14 days, extended while in use. When the server extends a session it sends the
  cookie again with a fresh `Max-Age`, so the browser keeps it as long as the server does.
- OAuth grants have no fixed end. Refresh tokens rotate on every use and lapse after 30 days without use, as today. An active connection never forces a new sign-in.
- Keys end at their chosen expiry, or never if none was chosen.

Why a key gets a default expiry and a grant does not: nothing renews a key, so a forgotten key stays valid until
someone revokes it, and the default expiry bounds that. A grant renews itself only while it is used (each refresh is
use), and 30 days without use ends it. This matches common practice: Google, GitHub and Slack grants to third-party apps
last until they are revoked or go unused, and a person who leaves is cut off by deprovisioning from the identity
provider (SCIM), not by expiring every grant.

Access ends on revoke, on the inactivity limits above, or when the principal leaves the identity provider (D14).

### D7. The write record lives in events
- Every change to who can see or do something emits an event carrying the record, and so does every other write to a
  document, its versions, threads or comments. A client's own events need none: their rows carry `via` themselves.
  Each record is written in the same transaction as the change.
- A record is written only when the change happened: reopening an open thread, resolving a resolved one, setting the
  note a version already has, or a second concurrent delete of the same thing records nothing.
- The record is `via`: `{ kind: 'session' | 'api_key' | 'oauth_grant' | 'system', authId, label, agent }`. `label` is
  the authorization's label copied at write time, so history reads correctly after a rename or revoke.
- The events API returns `via`. Comments and threads also return `via` (author, resolver), because readers use it.
- No record columns that nothing returns.
- Record events use namespace `primer` (D16) and audience `author`: the acting principal and the document's owner read
  them, and no one else. Today the owner sees all of these facts and the actor saw them when acting, so no one learns
  more than the screens show. A commenter cannot read the collaborator list or external recipients from the events API.
- A payload carries the facts themselves, so a record stays readable after the rows it names change. People are
  `{ id, email, name }` as they were at write time. Comment records carry ids only, never comment bodies.

| Type | Emitted when | Payload |
|---|---|---|
| `document-created` | a document is created (upload, MCP) | `title`, `visibility` |
| `document-updated` | title or description changes | `title` and/or `description`, each `{ from, to }` |
| `visibility-changed` | visibility changes | `from`, `to` |
| `document-deleted` | a document is deleted | `title` |
| `document-restored` | a deleted document is restored | `title` |
| `version-added` | a version is added | `versionNumber` (event `versionId` names the version) |
| `version-note-updated` | a version's note changes | `versionNumber`, `note` |
| `collaborator-added` | a person gets access | `person`, `role` |
| `collaborator-role-changed` | a collaborator's role changes | `person`, `from`, `to` |
| `collaborator-removed` | a collaborator loses access | `person`, `role` (the role they had) |
| `external-share-created` | an external share is created | `shareId` |
| `external-share-published` | a version is published to the share | `shareId`, `versionNumber` |
| `external-share-revoked` | an external share is revoked | `shareId` |
| `external-recipient-added` | a recipient is added | `shareId`, `recipientId`, `email` |
| `external-recipient-removed` | a recipient is removed | `shareId`, `recipientId`, `email` |
| `thread-created` | a thread is opened | `threadId`, `commentId` (its first comment), `anchor` (the anchor type) |
| `comment-created` | a reply is added | `threadId`, `commentId` |
| `thread-resolved` | an open thread is resolved | `threadId` |
| `thread-reopened` | a resolved thread is reopened (or a reply reopens it) | `threadId` |
| `comment-edited` | a comment is edited | `threadId`, `commentId` |
| `comment-deleted` | a comment is deleted | `threadId`, `commentId` |
| `comment-restored` | a deleted comment is restored | `threadId`, `commentId` |

- A coverage test enumerates every non-GET route and every MCP tool, and reads each write back from the events API
  (`?namespace=primer`), never from the row. It exempts MCP tools that only read by name, and nothing else a token can
  call. Writes that are personal to the caller have no document record, and are listed by name with that reason: a
  bearer revoking itself, and the caller's own folders (create, rename, delete, and filing a document in one or taking
  it out). Folders are personal: no one else sees them, and filing never changes who can see or do anything with the document.

### D8. Comment editing
A session edits and deletes its principal's comments. An authorization edits and deletes only the comments it wrote.

### D9. Agent label
- `Primer-Agent: <id>; label="<label>"` names the acting agent. It is accepted only on authenticated bearer requests
  and refused elsewhere.
- It is attribution only: recorded as asserted by that authorization, never read by a permission check, and open to
  any integration.
- The principal, the authorization label and the agent label are returned as separate fields. `authorDisplayName`
  means what it means today: the principal's name.
- Clients show the principal first and never truncate it. A 64-character agent label leaves the principal's name fully
  visible.
- An agent with no person behind it is a service account principal (D11). Its own name is the principal.

### D10. Visibility on create
- `visibility` is accepted on create (REST and MCP).
- A document created through an authorization starts private unless the request asks for `org`, which needs `share`.
- A document created in a session keeps today's default.

### D11. Service accounts
- A service account is an account in the identity provider. It signs in as itself and creates its own key in a session.
- Existing service accounts. A row flagged `users.is_service_account` (the seeded `service-claude`, and every account
  an admin created) is a service account that has not moved yet. It cannot sign in and holds admin-minted tokens.
  Each one is migrated:
  1. Create its identity-provider account.
  2. It signs in and creates a scoped key.
  3. What the old row owns moves to it.
  4. The tool switches to the new key.
  5. The old row's tokens retire and the row is removed.
- An existing account's tokens keep working until its step 4, so no tool stops working. The admin service-account
  routes stay until the last flagged row that cannot sign in is removed. Like `provision`, they refuse full access in
  every form (`full`, all five bundles, or fine scopes adding up to it).
- `is_service_account` marks a principal that is a service account, before and after it moves to the identity
  provider. It keeps service accounts out of people search and notification email, and it is how the no-full-access
  rule finds them. A flagged row that cannot sign in is one that has not moved yet.
  No single key or grant of a flagged principal holds full access: every place that creates one refuses it (the admin
  routes, its own key in a session, `provision`, consent), and Settings offers it no full-access switch.
- A principal whose sign-in carries the configured service-account claim is flagged `users.is_service_account` at that
  sign-in. Which claim and which value mean "service account" is deployment configuration: for example a group in
  Okta; another issuer names its own. The claim only sets the flag; its absence never clears it. A deployment that
  configures no claim flags nobody at sign-in.
- The cutover gives an existing unscoped key with no expiry every scope, a flagged account's key included. After the
  migration has run in an environment, each flagged account's full-access key is listed and fixed by hand.

### D12. `provision`
- `provision` is for installs that start with nobody at a browser. It is built into the released image as an entry
  point, like the purge job, so the same command runs in the image, in a bundled install and locally.
- It ensures that a principal and a scoped key (given its hash, label, scopes and expiry) exist. The principal is
  always named by its identity-provider issuer and subject; one named as a service account is also flagged
  `users.is_service_account` (D11). It is safe to repeat.
- It names only principals it created itself: the row records whether it was created as a service account, and a
  repeat must name it the same way, with the same email and name. Any other existing id is refused, even when the email
  and name match: a person who signed in, a principal from before `provision`, the seeded service account.
- It refuses full access for a service principal in every form (`full`, or all five bundles).
- It has `list` and `revoke`.
- The runbook says who runs it and with what access.
- A container test runs it inside the built image.

### D13. One way in
- Every client signs in with the OAuth authorization code flow and PKCE (S256): the claude.ai connector, other MCP
  clients, self-hosted agent platforms and the stdio MCP server. There is no device grant and no other sign-in flow.
- Callbacks are limited to the existing allow-list: the claude.ai connector's callback
  (`https://claude.ai/api/mcp/auth_callback`), a loopback `http` callback (`127.0.0.1` or `localhost`) on any port
  (RFC 8252), and a hosted agent platform's instance callbacks (below), with no fragment and no userinfo. The
  registration endpoint (RFC 7591) accepts only these, and is rate-limited. `/authorize` matches the callback exactly,
  a loopback one on any port. Clients are public and PKCE is required.
- A reserved domain, set in config. A deployment may name one hosted agent platform: its domain (for example
  `agents.example.com`), its display name and its one callback path (`OAUTH_PLATFORM_DOMAIN`, `OAUTH_PLATFORM_NAME`,
  `OAUTH_PLATFORM_CALLBACK_PATH`). They are deployment config, not code; all unset turns this off, and setting only
  some refuses to start. A callback is accepted when it is `https`, its path is exactly the callback path, and its host
  is exactly one DNS label under that domain (`<label>.agents.example.com`, compared without case): not the bare
  domain, not two labels deep, and with no port, query, fragment or userinfo.
- A matching client is a known client. A client whose only registered callback is such an instance callback is shown
  under the configured name, never the name it registered, with the instance's host and the single scopes page, like
  the claude.ai connector. Settings lists its grant with the instance's host, not the registered name, and still does
  after the configuration changes or is removed. A client that also registered any other callback is unverified (D3).
- Operator hosts only. Every host one label under the reserved domain must be operated by the platform operator,
  because the rule treats each of them as an instance: it is trusted under the platform's name and can receive
  authorization codes. The operator's own hosts there (a sign-in relay, a status page) are trusted like instances. A
  host there delegated to a third party, or left dangling, could receive an authorization code. Anything else, such
  as apps an agent builds, lives outside that level.
- A configuration change only stops new codes: `/authorize` and the consent approval both check the callback against
  the configuration in force. Grants and refresh tokens issued under an earlier domain or path keep working until the
  person revokes them in settings or an operator deletes the client rows, which deletes their grants and tokens; a
  refresh token unused for 30 days also ends by itself.
- Nothing else changes. The entries in code (the claude.ai connector) stay, and loopback stays for programs on the
  person's own machine.
- Dynamic client registration is deprecated in the MCP authorization specification as of 2026-07-28. Primer keeps it
  only in this allow-listed form. Client ID metadata documents (CIMD) are the planned path: claude.ai prefers them, and
  they let Primer retire registration before the specification removes it (no earlier than 2027-07-28).
- Why: it is the flow the MCP authorization specification describes. One flow means one consent page, one set of
  safeguards and one code path; a fixed allow-list keeps every callback either a known client or the person's own
  computer. Loopback does not work for an agent platform running on a server: the redirect lands on the person's own
  machine and the only way through is to paste the URL back. A hosted platform instead registers its own `https`
  callback under the reserved domain and signs in with two clicks, nothing pasted.
- Self-hosted agent platforms outside the reserved domain sign in through a loopback callback, like any native app.
- The stdio MCP server is a fixed public client (`primer-mcp`, registered with a loopback callback). It listens on
  `127.0.0.1` on a free port, opens the browser, and receives the code there.
- A client with no browser at hand (a CLI on a remote machine or in an SSH session) uses a scoped key from settings
  (D5).
- Risks and safeguards:
  - Loopback impersonation: anyone can register a loopback client under any name. The consent page marks every client
    unverified, except a known client (the claude.ai connector, or a hosted platform instance, on its known callback
    registered alone), which is shown under its known name. It shows first and prominently where approving sends the access (the callback host), and for a loopback
    callback warns that the access returns to a program on this computer, to approve only if the person started the
    sign-in there. Before any permission is offered, the person must confirm they started the sign-in themselves (D3).
    A malformed request shows an error on Primer rather than redirecting to the callback. The page cannot be framed.
  - Silent consent reuse: an existing grant that covers the request skips the page only for a verified client, for the
    same client and its registered callback. An unverified client gets the page every time.
  - Code theft: the code goes only to the registered callback, and only the holder of the PKCE verifier redeems it.
- Approval issues a grant (D4), listed and revocable in settings like any grant.
- The old device login (`/api/device`) and its page are removed in this change. Keys it issued keep working with the
  default bundle (Cutover).

### D14. Leaving the identity provider ends access
- Delivered by SCIM 2.0 in the next change, with an owner on the PR. It is a gate before any hosted rollout.
- The identity provider (Okta, or any SCIM provider) sends `active=false` when a person is deactivated or unassigned
  from Primer. Primer disables the principal and, in one transaction, deletes its sessions, revokes its keys and deletes
  its grants (their tokens cascade). It then rechecks open streams, which close. Reactivation requires a fresh sign-in;
  nothing revoked comes back.
- Suspension is not a deprovisioning signal.
- Before hosted rollout, a test on a real identity-provider test user: deactivation and unassignment each end live
  sessions, keys, grants and open streams.
- No fail-closed freshness window: requiring a recent identity-provider check would pause everyone during an
  identity-provider outage, and every self-hosted install without SCIM. Comparable services do not do it.
- Possible later: an admin "deactivate in Primer" action, and a periodic status poll as a backstop.

### D15. Audience binding (RFC 8707)
`resource` is the issuer or `<issuer>/mcp`. A token issued for either works on REST and on `/mcp`. Clients that send
`scope=primer` get the default bundle (`read`, `write`, `share`).

### D16. The `primer` event namespace
Only the server writes events in `primer` or beneath it. A client write there is refused. A read that names no namespace
leaves these rows out, so a client that read events before this change sees the same rows (apart from any it wrote in
`primer` itself before the namespace was reserved, still readable by name); a reader asks for them by name
(`?namespace=primer` or `primer/*`).

## Cutover: existing credentials keep working

Existing credentials keep working. Keys people created keep exactly the access they had; connectors and old
device-login keys get the default bundle, which leaves out `delete` and `share_external` (declared difference 4). The
migration writes each one's scopes explicitly, so nothing is left unscoped afterwards.

| Existing credential | Before | After |
|---|---|---|
| Unscoped API key a person created | everything the principal can do | all five scopes |
| Key from the old device login (`/api/device`) | everything the principal can do | the default bundle: `read`, `write`, `share` |
| Scoped API key | its scopes; could not widen to org, delete or share externally | exactly its scopes, plus `documents:create_org` if it could create documents |
| OAuth grant (MCP connectors) | everything the principal can do | the default bundle: `read`, `write`, `share` |
| Admin service token | its scopes | exactly its scopes (plus `documents:create_org` as above), or every scope when it had none (D11), until D11 retires it |

Connectors and old device-login keys get the bundle a person approving today gets by default, so the same client holds
the same access whenever it connected. Keys people created keep exactly what they had. The mapping has no end date:
each credential lives by D6.

`documents:create_org` (in `share`) lets a key create a document as org-visible when the request asks for `org` (D10),
without the right to widen an existing document later. Before, a create-capable key made every document org-visible;
now its documents start private, and the migration adds `documents:create_org` once, to keys holding
`documents:write`, so they can still ask for `org` (declared difference 3).

Declared differences for existing credentials:
1. Managing keys and grants becomes session-only (D2). Self-revocation stays.
2. An authorization edits or deletes only comments it wrote (D8). Before, any credential could edit its principal's
   comments.
3. Documents created through an authorization start private unless the request asks for `org` (D10). Before, they were
   org-visible. Clients that mean `org` send it.
4. Connectors and old device-login keys lose `delete` and `share_external`. They get them back by connecting again and
   ticking them.

Nothing else changes for an existing credential. The upgrade test checks this mapping and the four differences; it
does not claim to prove that nothing else changes.

## Deploy

The first deploy stops every old replica, migrates, then starts the new version. Old and new versions never run side
by side, so the migration adds no compatibility paths for them.

## In this change
D1 to D10, D12, D13, D15 and D16, including the stdio MCP server's sign-in, and D11's first stage: a service account
signs in and creates its own key. Migrating the existing flagged service accounts (D11 steps 1 to 5) is staged: their
tokens and the admin service-account routes stay until then.

## Separate changes, each landing with its consumer
- Identity-provider deactivation by SCIM (D14): the next change, before any hosted rollout.
- Revocation across replicas and a shared rate limiter: with the multi-replica change, where streams first fan out
  across processes.
- Workload Authorization Grants for service accounts: #199.
- Retiring the existing flagged service accounts and the admin service-account routes (D11 steps 3 to 5): after each
  tool has switched to its own key.

## Checks
- A request without scopes cannot create a key. A token whose stored scopes are empty or unrecognised is refused.
- After two changes to one document through two authorizations, both are recoverable from the events API with
  `?namespace=primer`. A read that names no namespace returns no `primer` rows.
- Creating a thread, replying and resolving are each recoverable from the events API, and a resolve's record outlives
  a reopen. A write that changes nothing records nothing.
- Each record event is readable from the event alone, and a commenter cannot read the collaborator list or external
  recipients from the events API.
- Registration accepts the claude.ai connector's callback, a loopback callback, and, when a hosted platform is
  configured, an `https` callback on its callback path one label under its domain; it refuses any other. A client
  whose only callback is such an instance callback gets the single scopes page under the configured name and the
  instance's host. The consent page marks an unverified client and shows its callback host, and an unverified client
  never skips it.
- The stdio MCP server signs in over a loopback redirect.
- A session extended by use gets its cookie again with a fresh `Max-Age`.
- With a 64-character agent label, the principal's name is fully visible, and `authorDisplayName` matches today.
- The connector's consent page shows `share_external` and `delete`, unticked.
- `provision` runs inside the built image and refuses an id it did not create.
- A client write to `primer/*` is refused.
- Every existing credential type authenticates after the migration, with the scopes in the cutover table.
- No principal exists that cannot sign in, once D11's migration is complete.
- Before merge, a staging run with the real clients: the hosted connector, the stdio MCP server, a key-based
  integration, and the service account.
