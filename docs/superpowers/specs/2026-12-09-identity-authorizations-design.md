# Identity as authorizations: design

Status: agreed 2026-12-09 (owner; Daryl Collins' proposal "Agent identity in Primer",
https://primer.polygon.tools/d/01a25a8d-70ec-7538-a588-29e2e8a2fe54, adopted with the additions below; reply posted in
#wg_aiden). Replaces the agent-row identity model in #193. Builds on chunk 1 (#193), adapts chunks 2 and 3 (#194, #195).

## Intent

Primer cannot know whether a caller is an AI agent; it knows who approved a credential and what that credential allows.
So identity stays with accountable principals (people, and service accounts such as Claude Tag), and everything that
acts for a principal (MCP connectors, CLIs like padd, AidenHQ instances, scripts) is an **authorization**: a named,
scoped, listable, revocable OAuth grant or API key. The server enforces the principal's live access narrowed by the
authorization's scopes, and every write records which authorization made it. One rule for every way of connecting.

## Principles (from the proposal)

- Principals are people and service accounts. Software acting for a person is not a principal.
- Each deployment trusts one issuer; sign-in is OIDC (Okta at Polygon; for AidenHQ's bundled Primer, the AidenHQ
  instance). No proxy sign-in.
- Delegation is an authorization, not an identity.
- Crossing trust domains is federation or a grant, never a shared database or a trusted header.

## Decisions

1. **No agent rows.** Remove `users.kind`, `users.via_user_id`, migration 0017's agent conversion, `routes/agents.ts`,
   the Agents settings section, `ensureOAuthAgent`, and every kind-keyed rule (editor cap, forced-private, thread
   rule, NOT_GRANTABLE-for-agents). The identity migration is 0015 on master (bottom of the stack); c1's migrations renumber above it and its old
   0017_agent_identities is deleted (see the plan).
2. **Write provenance.** Every authored row and event records `via`: either the principal's browser session, or an
   authorization (its id and its label, copied at write time, plus an optional agent label, below). History reads
   "Mudit via AidenHQ" or "Researcher (via Mudit)" and survives revocation. Covers documents, versions, threads,
   comments, events and status, suggestions, live (y/hub) edits, records and widgets (`updated_by` in #195 stays a
   principal id; provenance is recorded beside it).
3. **Agent label.** An authorization may name the acting agent per request (header `Primer-Agent: <stable id>;
   label="Researcher"`). It is display and attribution only, never used for authorization. Accepted only on bearer
   requests; recorded with the write. This lets one AidenHQ grant cover ~10 named agents. (Upgrade path if agents ever
   call Primer directly: RFC 8693 token exchange with an actor.)
4. **Scopes.** Six consent-level scopes, each a bundle of fine route scopes (the fine `ROUTE_SCOPES`/`TOOL_SCOPES`
   tables stay; existing keys keep exactly their fine scopes, so nothing widens at cutover):
   | Scope | Fine scopes | Covers |
   |---|---|---|
   | `read` | documents:read, users:read | docs, versions, comments, live doc, records, widgets, events + streams, people, user lookup |
   | `write` | documents:write, comments:write, events:write | create (incl. live/immutable choice), versions, live edits, records, widgets, comments, replies, resolve, suggestions, events, status |
   | `share` | collaborators:manage, documents:publish (new) | collaborators; making a document org-visible, incl. at creation |
   | `share_external` | documents:share_external (new) | every external-share route |
   | `delete` | documents:delete (new) | delete and restore (restore of a doc with an external share also needs `share_external`) |
   | `decide` | (flag) | writes through this authorization count as the principal's own word, like session writes |
   Owner actions that were NOT_GRANTABLE become grantable fine scopes. Session-only stays: token/grant management,
   device approval, OAuth consent, admin, folders, presence heartbeat.
5. **Consent.** The consent page shows the scopes the client requests; `read`, `write`, `share` ticked;
   `share_external`, `delete`, `decide` unticked; a "Full access" switch ticks all. The person names the grant
   (pre-filled from the client name). Refresh never widens scopes. Consent form is CSRF-protected in every mode.
   Granted scopes are returned in the token response; `403 insufficient_scope` advertises what is missing.
6. **Grants as records.** OAuth grants and API keys are listed together in settings: label, scopes, created, last
   used, expiry; rename and revoke. Revoking a grant revokes its whole token family and closes its SSE streams and live
   sockets on every replica. `/oauth/revoke` (RFC 7009) still ends only the presented token (a refresh token with its
   rotation family). Keys may carry an expiry (the settings form defaults to 90 days; an API request without
   `expiresAt` gets no expiry, and without `scopes` gets every scope except `decide`, as before).
7. **Defaults for documents created through an authorization:** private, like Google Docs (owner, 2026-12-09, final).
   An authorization holding `share` (ticked by default) may make a document org-visible, at creation or later, where
   relevant or when asked; agents decide that themselves. `visibility` lands on create (REST, MCP, and the Claude
   plugin's create tool) in the same change. padd and Claude Tag pass `visibility: org` where they mean it before
   cutover.
8. **"Is this the person's own act?"** = written through a session, or through an authorization with `decide`. One
   rule replaces the three AI-vs-human checks (MCP channel, users.kind, records route).
9. **Device grant.** Replace the custom `/api/device` JSON flow with the standard OAuth 2.0 Device Authorization Grant
   (RFC 8628): `device_authorization_endpoint` in metadata, `/oauth/token` with
   `urn:ietf:params:oauth:grant-type:device_code`. The approval page is the consent page (label + scopes). It issues
   an OAuth grant (access + rotating refresh), not a 90-day person PAT. The published stdio MCP CLI migrates; the old
   `/api/device` endpoints answer with an upgrade message (not silently broken).
10. **Audience binding.** Tokens are bound to Primer (RFC 8707 `resource`); accepted on REST and `/mcp`. The claude.ai
    connector's `scope=primer` and `resource=<issuer>/mcp` keep working (`primer` = the default bundle).
11. **Hosted callbacks.** No allowlist change: hosted AidenHQ instances use the device grant.
12. **No proxy mode.** Remove `AUTH_MODE=proxy`, `auth/proxy.ts`, its consent branch, config, docs, changesets, and
    its y/hub auth-plugin paths (#194). Sign-in is OIDC with a configurable issuer (generalise the Okta adapter).
13. **Provisioning step.** A supported, declarative operator command (`primer provision`): ensure this principal
    (person or service account, keyed by issuer + subject) and this scoped key (given its hash, scopes, label, optional
    expiry) exist; safe to repeat. Used by AidenHQ's bundled Primer instead of SQL writes, and by Claude Tag.
14. **Claude Tag.** `service-claude` becomes an ordinary service account principal. No revoke-first: provision its key,
    move ownership, verify org publishing, then retire old service tokens. The admin service-token routes stay until
    the move is done (dated operator step).
15. **Cutover.** Every key carries explicit scopes; there is no unscoped path (Daryl, 2026-12-09). Existing OAuth
    grants get `read`+`write`+`share` (fine: documents:read, users:read, documents:write, comments:write, events:write,
    collaborators:manage, documents:publish). Existing scoped keys keep their fine scopes, and keys holding
    documents:write also get documents:publish so they can still publish to the org (by asking for it explicitly). Existing unscoped keys map to the explicit full set minus `decide`.
    One behaviour for every credential.
16. **Claude Tag keeps the `service-claude` principal id** (no ownership move): it becomes an ordinary service account
    in place, gets a provisioned scoped key, then the old service tokens retire.
17. **AidenHQ's bundled OIDC issuer emits the existing Primer user id as `sub`**, so Primer needs no (issuer, sub)
    mapping table.
18. **`visibility` on create** (REST and MCP) lands in the same change.
19. **PR shape (Daryl, owner 2026-12-09):** the identity change is its own PR against master at the bottom of the stack
    (scopes, grants and consent, write provenance + events API, device grant, audience binding, provisioning, no proxy
    mode; on master there are no agent rows). #193 then merges it and deletes its agent-row code; #194/#195 adapt.

## Build requirements (Codex Sol-high review of this spec, 2026-12-09)

1. **Per-operation checks, including arguments.** Creating org-visible needs `documents:write` + `documents:publish`;
   a visibility-only PATCH needs the scope for that transition; collaborator-by-email also needs `users:read`; restore
   that would reactivate an external share needs `share_external`, checked atomically. Session-only routes reject every
   bearer, scoped or not. Coverage tests span REST routes, MCP tools and hub (socket) actions.
2. **No capability change at cutover**, proven by a test comparing old vs new effective permissions for each existing
   credential type (private documents, collaborator management, comment edits, live ops). Bearer hub access stays
   read-only (including awareness); live edits go through the MCP/REST ops path.
3. **Provenance snapshot on every mutation:** principal, authorization id + label, agent label, and `own_act`
   (session, or authorization with `decide`). Legacy and system writes are marked as such. Same server context for
   REST, MCP, hub edits, records, widgets, suggestions and derived events.
4. **Comment edits:** an authorization may edit or delete only comments it wrote, unless it has `decide` (owner
   decision 2026-12-09); a session may edit its principal's comments as today. Resolving threads is `write`.
5. **Primer-Agent header:** one value, only on authenticated bearer REST/MCP requests; rejected on session, consent and
   hub requests; invalid bearer auth fails before any cookie fallback. ID: bounded ASCII, scoped to the authorization.
   Label: bounded, normalized, no control or bidi characters. Escaped wherever rendered (HTML, Markdown, logs), and
   always shown with the principal and grant ("Researcher (via Mudit, AidenHQ)").
6. **Consent and refresh** bind to one persisted grant: single-use, session-bound CSRF transaction fixing client,
   requested scopes and resource. Full access available when requested. Existing consent skips the prompt only within
   its approved scopes and resource. `primer` + `<issuer>/mcp` stay valid under one explicit Primer audience. Rotation,
   replay detection and revocation serialize on the grant; client, audience and scope ceiling never change.
7. **Device grant (RFC 8628):** redemption bound to the client and a one-use, unexpired device code; user-code attempts
   rate-limited across replicas; the approval page shows the signed-in account, requested scopes and the client label
   marked unverified; clients honour `interval` and persistent `slow_down` (+5s); device codes never reach model
   output; refresh serialized; logout revokes. The old `/api/device` endpoints keep working through the CLI rollout
   (both login paths ship first), then answer with an upgrade message.
8. **Revocation by grant id across replicas:** access and refresh tokens and connection registrations (SSE watchers,
   live_connections) link to the grant; revoking a grant revokes all of them and closes streams and sockets on every
   replica (cross-replica notification, retries, bounded expiry on both branches).
9. **Staged cutover:** schema first; legacy access-token rows without a family id drain under an explicit policy
   (expire at their 1 h TTL; refresh issues a family). Old device endpoints stay through the client rollout; bearer
   self-logout kept. Claude Tag and padd send explicit visibility and are verified publishing before old credentials
   retire. Bundled AidenHQ upgrade is gated on its OIDC issuer and subscriber readiness. `(issuer, sub)` maps to
   existing principal ids. Where the old 0017 ever ran (dev/staging), a forward repair migration converts it.
10. **Legacy unscoped keys** map to the explicit full scope set minus `decide` (it is a new meaning no old credential
    had); the new "Full access" switch includes `decide` (owner decision 2026-12-09).

## Out of scope / later

Workload Authorization Grants for service accounts (0xPolygon/primer#199). DPoP. ID-JAG / Okta XAA / enterprise-managed
authorization. Okta deprovisioning feed (before hosted rollout, separate). AidenHQ side (connector scopes + agent label,
OIDC issuer for the bundle, provisioning call) lands as AidenHQ PRs.

## Risks

- Data migration from agent rows (none in production: #193 is unmerged; bundled AidenHQ installs have one agent row,
  "AidenHQ agents", whose documents move to the owner).
- Deployed clients: claude.ai connector, stdio CLI, padd, Claude Tag. Each keeps working or gets an explicit upgrade.
- Live editing (#194/#195) stores actor ids permanently; provenance must be in place before it ships.
