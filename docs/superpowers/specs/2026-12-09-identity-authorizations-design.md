# Identity as authorizations: design

Status: revised after review of #200 (rev 2). The code in #200 will be rebuilt from this document once it is agreed. The
PRs stacked above #200 stay unchanged until then.

## Intent

Primer cannot know what kind of program holds a credential. It knows two things: who approved the credential, and what
the credential allows. Identity therefore stays with accountable **principals**: people, and service accounts that sign
in through the identity provider. Anything that acts for a principal is an **authorization**: an OAuth grant or an API
key that is named, scoped, listable and revocable. MCP connectors, CLIs, scripts and agent platforms are all
authorizations. The server enforces the principal's live access narrowed by the authorization's scopes, and every change
records which authorization made it.

## Principles

1. Principals are people and service accounts, and every principal can sign in through the deployment's identity
   provider. No principal exists that cannot sign in.
2. Each deployment trusts one OIDC issuer. There is no proxy sign-in.
3. Delegation is an authorization, not an identity. Every new authorization's scopes were chosen by a person in a
   session.
4. The write record stores facts only: a session, or which authorization, plus the agent label as asserted. It stores no
   verdict about what kind of actor made the change.
5. Primer's own events live in a namespace only the server writes.

## Decisions

### D1. No agent rows
No `users.kind`, no `via_user_id`, no agent users. Everything that acts for a principal is an authorization.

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

Session-only, for every bearer: creating, listing and changing keys and grants; OAuth consent; device approval; admin.
A bearer may still revoke itself (logout).

A stored scope list that is empty or contains nothing recognised is refused, never read as access.

### D3. Consent
- The consent page shows every scope, whatever the client requested. `read`, `write` and `share` are ticked;
  `share_external` and `delete` are unticked. A "Full access" switch ticks all five.
- The person names the grant; the field is pre-filled from the client name.
- The consent transaction is single-use, bound to the session, and fixes the client, redirect URI, PKCE challenge,
  resource and the scopes offered.
- A grant's scopes never change in place: approving a different set replaces the grant. Settings can narrow a grant or
  revoke it; widening goes through consent again.
- A refresh never widens a grant.

### D4. Authorizations are records
- Keys and grants are listed together in settings with their label, scopes, key prefix, created, last used and expiry.
  Each can be renamed or revoked.
- Revoking a grant revokes all of its tokens and closes its streams.
- `/oauth/revoke` revokes the one login (its refresh family), not the whole grant. Revoking a whole grant is a settings
  action. Replaying a rotated refresh token revokes the whole grant.

### D5. Every new credential is chosen
- Creating a key requires scopes, through the API as well as the form. A request without `scopes` is refused.
- A new key gets a default expiry of 90 days. The person can choose another expiry, or none, when creating it.
  Admin service tokens (D11) keep today's default: no expiry unless one is given.

### D6. Lifetimes
Once someone has signed in or approved a grant, their access stays for as long as they use it:
- Browser sessions slide, as today: 14 days, extended while in use.
- OAuth grants have no fixed end. Refresh tokens rotate on every use and lapse after 30 days without use, as today.
  An active connection never forces a new sign-in.
- Keys end at their chosen expiry, or never if none was chosen.

Access ends on revoke, on the inactivity limits above, or when the principal leaves the identity provider (D14).

### D7. The write record lives in events
- Every change to who can see or do something emits an event carrying the record: visibility changes; collaborator
  add, role change and removal; external-share recipients, publish and revoke; delete and restore; comment edits and
  deletions.
- The record is `via`: `{ kind: 'session' | 'api_key' | 'oauth_grant' | 'system', authId, label, agent }`. `label` is
  the authorization's label copied at write time, so history reads correctly after a rename or revoke.
- The events API returns `via`. Comments and threads also return `via` (author, resolver), because readers use it.
- No record columns that nothing returns.
- A coverage test enumerates every non-GET route and every MCP write tool, and exempts nothing a token can call.
  Two kinds of write have no document to record on and are listed by name: a bearer revoking itself, and the caller's
  own folders (create, rename, delete), which no one else sees. Filing a document in a folder is recorded.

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
- Migrating the Claude assistant from the seeded `service-claude` row:
  1. Create its identity-provider account.
  2. It signs in and creates a scoped key.
  3. What `service-claude` owns moves to it.
  4. The assistant switches to the new key.
  5. `service-claude`'s tokens retire and the row is removed.
- The existing service tokens keep working until step 4, so the assistant never stops working. The admin service-token
  routes stay until step 5.

### D12. `provision`
- `provision` is for installs that start with nobody at a browser. It is built into the released image as an entry
  point, like the purge job, so the same command runs in the image, in a bundled install and locally.
- It ensures that a principal (identity-provider issuer and subject) and a scoped key (given its hash, label, scopes
  and expiry) exist. It is safe to repeat.
- It refuses to name an existing person's id, and refuses full access for a service principal.
- It has `list` and `revoke`.
- The runbook says who runs it and with what access.
- A container test runs it inside the built image.

### D13. Device authorization grant (RFC 8628)
- For clients that cannot receive a redirect: a CLI on a remote machine or in an SSH session, and server-side agent
  platforms on private networks.
- It is the same pattern as `gh auth login`, `az login --use-device-code`, `aws sso login`, Google's OAuth for
  limited-input devices, and Okta's own device authorization grant.
- Safeguards:
  - The approval page is the consent page (D3) and shows the signed-in account and the scopes.
  - The client's name is marked unverified.
  - User codes are short-lived, single-use and rate-limited per person.
  - Device codes never reach model output.
  - Approval issues a grant (D4), not a key.
- The old `/api/device` flow keeps working until the stdio MCP server's device-grant release has shipped, then retires
  in its own change.

### D14. Leaving the identity provider ends access
- When a principal is deactivated in the identity provider, Primer disables the principal, ends its sessions, and
  revokes its keys and grants.
- Delivered by the identity provider's standard deactivation feed (SCIM 2.0 user deactivation), in its own change.
- This is a gate before any hosted rollout; the bound is stated in that change.

### D15. Audience binding (RFC 8707)
`resource` is the issuer or `<issuer>/mcp`. A token issued for either works on REST and on `/mcp`. Clients that send
`scope=primer` get the default bundle (`read`, `write`, `share`).

### D16. The `primer` event namespace
Only the server writes events in `primer` or beneath it. A client write there is refused.

## Cutover: existing credentials keep what they had

Existing credentials keep working, with exactly the access they had before. The migration writes each one's scopes
explicitly, so nothing is left unscoped afterwards.

| Existing credential | Before | After |
|---|---|---|
| Unscoped API key (including keys from the old device login) | everything the principal can do | all five scopes |
| Scoped API key | its scopes; could not widen to org, delete or share externally | exactly its scopes, plus `documents:create_org` if it could create documents |
| OAuth grant (MCP connectors) | everything the principal can do | all five scopes |
| Admin service token | its scopes | exactly its scopes (plus `documents:create_org` as above), until D11 retires it |

`documents:create_org` (in `share`) lets a key create org-visible documents, as create-capable keys did before, without
the right to widen an existing document later.

Declared differences for existing credentials:
1. Managing keys and grants becomes session-only (D2). Self-revocation stays.
2. An authorization edits or deletes only comments it wrote (D8). Before, any credential could edit its principal's
   comments.
3. Documents created through an authorization start private unless the request asks for `org` (D10). Before, they were
   org-visible. Clients that mean `org` send it.

Nothing else changes for an existing credential. The upgrade test checks this mapping and the three differences; it
does not claim to prove that nothing else changes.

## Deploy

The first deploy stops every old replica, migrates, then starts the new version. Old and new versions never run side
by side, so the migration adds no compatibility paths for them.

## In this change
D1 to D12, D15 and D16, plus D13's device grant and the stdio MCP server's use of it.

## Separate changes, each landing with its consumer
- Revocation across replicas and a shared rate limiter: with the multi-replica change, where streams first fan out
  across processes.
- Retiring `/api/device`: after the stdio MCP server's device-grant release has shipped.
- Identity-provider deactivation (D14): before any hosted rollout.
- Workload Authorization Grants for service accounts: #199.

## Checks
- A request without scopes cannot create a key. A token whose stored scopes are empty or unrecognised is refused.
- After two changes to one document through two authorizations, both are recoverable from the events API.
- With a 64-character agent label, the principal's name is fully visible, and `authorDisplayName` matches today.
- The connector's consent page shows `share_external` and `delete`, unticked.
- `provision` runs inside the built image and refuses an existing person's id.
- A client write to `primer/*` is refused.
- Every existing credential type authenticates after the migration, with the scopes in the cutover table.
- No principal exists that cannot sign in, once D11's migration is complete.
- Before merge, a staging run with the real clients: the hosted connector, the stdio MCP server, a key-based
  integration, and the service account.
