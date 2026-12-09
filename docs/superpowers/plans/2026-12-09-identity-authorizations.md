# Identity as authorizations: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Principals are people and service accounts. Everything acting for one is a named, scoped, revocable authorization: an OAuth grant or an API key. The change lands as its own PR against `master`, at the bottom of the stack. Then #193 (c1), #194 (c2) and #195 (c3) merge it down and adapt.

**Architecture:**
- **One request model.** Every request resolves to an `AuthUser` (the principal) that carries a `Provenance` snapshot: a session, an API key or an OAuth grant. A bearer request always carries explicit fine scopes, because no unscoped path is left. A session carries none.
- **Scopes.** Routes and MCP tools need fine scopes, with argument checks where an argument changes the power needed. Bundle names, fine names and descriptions live in one table.
- **Grants.** A grant is a row. Codes, tokens, device authorizations and open streams point at it. Revoking it is broadcast to every replica over Postgres `NOTIFY`.
- **Device login.** It follows RFC 8628 on `/oauth/token`, and its approval page is the same consent page.
- **Provisioning** is a declarative CLI.

**Tech Stack:** TypeScript, Hono, Drizzle + Postgres 17, vitest, pnpm monorepo:
- `apps/api` = `@primer/api`
- `apps/web` = `@primer/web`
- `apps/mcp` = `@polygonlabs/primer-mcp`, the stdio CLI and the Claude plugin's MCP server
- `packages/api-types` = `@polygonlabs/primer-api-types`
- `plugins/primer` = `@polygonlabs/plugin-primer`

**Spec:** `docs/superpowers/specs/2026-12-09-identity-authorizations-design.md`. Decisions D1-D19 and build requirements B1-B10 are fixed. On master, D1 (no agent rows) and D12 (no proxy mode) have nothing to remove; that work happens in the c1 adaptation.

## Global Constraints

- **Branches and worktrees.** Never rebase, force-push or `git stash`.

  | Branch | Worktree | Base | PR |
  |---|---|---|---|
  | `identity/authorizations` | `wt-id-base` | `origin/master` 253abdf | new PR → `master` |
  | `id/c1` | `wt-id-c1` | | #193 |
  | `id/c2` | `wt-id-c2` | | #194 |
  | `id/c3` | `wt-id-c3` | | #195 |

  c1 takes `git merge identity/authorizations`; c2 takes `git merge id/c1`; c3 takes `git merge id/c2`.
- **Migrations (base).**
  - Master ends at `0014_api_token_scopes` (`when` 1792601480321). The base PR adds one migration, `0015_identity_authorizations`.
  - Its journal `when` is `1795036339000`. That is above 0014 and below c1's `0015_threads_across_versions` (`when` 1795036339972). Drizzle applies a migration only when its `when` is newer than the last one applied, so the base migration must sort before every stack migration.
- **Migrations (down the stack).**
  - c1 renumbers its `0015_threads_across_versions` → `0016`, renumbers `0016_version_originals` → `0017`, and keeps both `when` values.
  - c1 deletes `0017_agent_identities`.
  - c2's 0018-0020 and c3's 0021 keep their numbers.
  - Snapshots are regenerated per branch (Tasks 14, 18, 20).
- **Old and new replicas share the schema during a deploy.** `apps/api/Dockerfile:58` runs `migrate.js` at start, so old master replicas run against the new schema. Migration 0015 therefore only adds tables, nullable columns and defaulted columns, and keeps every existing unique index. Code enforces the new invariants.

  Old replicas keep writing legacy values until they are gone: master's `/api/device/token` and `POST /api/tokens` insert `scopes = NULL`, and master's consent upsert rewrites a consent's scopes to `['primer']`. So the read path normalises every stored scope list through one function:

  `normalizeStoredScopes(raw, kind: 'api_key' | 'oauth')`
  - `NULL` on an API key → `LEGACY_FULL_ACCESS`
  - `'primer'` on an OAuth row → the D15 set
  - unknown names are dropped

  The SQL backfill does the same conversion once. The read-path mapping can be removed in a later release, after a second sweep.
- **Running tests.**
  - Every test runs as `~/.local/bin/tmo 600 <cmd>`.
  - DB setup: `pnpm db:up && pnpm --filter @primer/api db:migrate:test`.
  - Typecheck: `~/.local/bin/tmo 600 pnpm -r exec tsc --noEmit`.
  - Parallel lanes use separate worktrees branched from the base branch after Task 1, and each lane sets its own `DATABASE_URL_TEST` (`…/primer_test_<lane>`).
- **Review before every push.** Run a Codex Sol-high review in the background:
  `codex exec review --base <base> -m gpt-6.2-sol -c model_reasoning_effort=high -o <scratchpad>/review-<branch>.md < /dev/null`

  | Branch | Review base |
  |---|---|
  | base | `origin/master` |
  | c1 | `origin/chunk1/stateless-collab` |
  | c2 | `origin/chunk2/live-docs` |
  | c3 | `origin/chunk3/rich-live` |

  Fix every important finding first. No branch is pushed in the middle of its task list.
- **Scope names** live only in `packages/api-types/src/scopes.ts`. Two exceptions must be edited on a rename: the literal arrays in the 0015 backfill SQL, and the expected values in the upgrade test.
- **Untrusted labels.** Grant labels, client names and agent labels pass through `sanitizeLabel` (control, format and bidi characters removed, whitespace collapsed, at most 64 characters). They are escaped wherever rendered: HTML, Markdown, email and logs.
- **Deployed clients keep working or get an explicit message.**
  - The claude.ai connector: `scope=primer`, `resource=<issuer>/mcp`.
  - The stdio CLI on `/api/device`.
  - padd and Claude Tag, which use API keys and send `visibility: org` where they mean it, before cutover. Master's upload ignores unknown form fields (`routes/upload.ts:19-21`), so they can send the field today.
  - The admin service-token routes stay.
- **Tests stay minimal.** Use a few end-to-end tests per behaviour.

## Review Focus

1. **A credential minted before the deploy does what it did on master, except for the declared differences.** The credentials are: an unscoped PAT, padd's scoped key, Claude Tag's service key and claude.ai's OAuth token. The declared differences are private-by-default, the session-only routes, comment edits without `decide`, and OAuth losing delete and external share. Test: `capabilityEquivalence.test.ts` (Task 12).
2. **An invalid bearer header sent with a valid session cookie gets 401 and never falls back to the cookie.** Test: `bearer.test.ts` (Task 1).
3. **Revoking a grant on one replica closes a stream held by another within one NOTIFY round-trip.** Test: `revocation.crossReplica.test.ts` (Task 5).
4. **A replayed, cross-session or tampered consent form never mints a code.** Test: `authorize.test.ts` (Task 4).
5. **An agent label with bidi or control characters, quotes or `<script>` is stored normalised and rendered escaped.** That covers the consent page, settings, comment DTOs, event rows and email. Test: `agentHeader.test.ts` (Task 2).

---

## Shared definitions (Task 1 produces them; every later task consumes them)

**`packages/api-types/src/scopes.ts`** is the single scope table, re-exported from `index.ts`.

| Name | Kind | Members / meaning |
|---|---|---|
| `documents:read`, `users:read`, `documents:write`, `comments:write`, `events:write`, `collaborators:manage` | fine | existing |
| `documents:publish` | fine (new) | org-visible at create, or widen to org |
| `documents:share_external` | fine (new) | every external-share route |
| `documents:delete` | fine (new) | delete and restore |
| `decide` | fine (new) | writes count as the principal's own act, and the authorization may edit or delete any of the principal's comments |
| `read` | bundle | documents:read, users:read |
| `write` | bundle | documents:write, comments:write, events:write |
| `share` | bundle | collaborators:manage, documents:publish |
| `share_external` | bundle | documents:share_external |
| `delete` | bundle | documents:delete |
| `decide` | bundle | decide |

Exports from `scopes.ts`:
- **Fine scopes:** `API_TOKEN_SCOPES`, `ApiTokenScope` and `API_TOKEN_SCOPE_DESCRIPTIONS`, under their existing names.
- **Bundles:** `CONSENT_SCOPES`, `ConsentScope`, `SCOPE_BUNDLES` and `CONSENT_SCOPE_DESCRIPTIONS`.
- **Named sets:**
  - `DEFAULT_CONSENT = ['read','write','share']`
  - `LEGACY_OAUTH_SCOPE = 'primer'` (expands to `DEFAULT_CONSENT`)
  - `FULL_ACCESS`: every fine scope
  - `LEGACY_FULL_ACCESS`: `FULL_ACCESS` minus `decide` (B10)
- **Helpers:**
  - `expandConsent(wire: string): ApiTokenScope[] | null`
  - `describeScopes(fine): { bundles: ConsentScope[]; extra: ApiTokenScope[] }`
  - `bundleOf(fine): ConsentScope`

**Provenance.** The type is in `packages/api-types/src/provenance.ts` and the helpers in `apps/api/src/lib/provenance.ts`.

```ts
type Provenance = {
  principal: string;
  kind: 'session' | 'api_key' | 'oauth_grant' | 'system';
  authId: string | null;          // api_tokens.id or oauth_consents.id (the grant)
  label: string | null;           // copied at write time
  agent: { id: string; label: string } | null;
  ownAct: boolean;                // session, or an authorization holding `decide`
};
```

Helpers:
- **Constructors:** `sessionProvenance(userId)`, `keyProvenance(userId, key)`, `grantProvenance(userId, grant)` and `SYSTEM_PROVENANCE(principal)`.
- **`isOwnAct(p)`.**
- **`actorLabel(displayName, p)`** renders the display name in one of three shapes:
  - `Mudit` for a session;
  - `Mudit via AidenHQ` for an authorization;
  - `Researcher (via Mudit, AidenHQ)` for an agent.

Storage and wire format:
- DB rows store `jsonb`. NULL means a row written before the cutover (legacy). The DTO shows it as `via: null`, with `ownAct` unknown.
- The DTO field is `via: ProvenanceDTO | null`, which is `Provenance` without `principal`.

**Request types (`apps/api/src/app.ts`).**
- `AuthUser` = `{ id; email; displayName; via: Provenance }`.
- `AppVariables` adds `authorization?: { kind: 'api_key' | 'oauth_grant'; id; label; resourcePath?: '/' | '/mcp' }`.
- `tokenScopes` is always set for a bearer.

**Grants module: `apps/api/src/auth/oauth/grants.ts`.**
- `createGrant({ userId, clientId, label, scopes, resourcePath }): Promise<GrantRow>`.
  - The `(user_id, client_id)` unique index stays, for the rolling deploy.
  - Approving the same or a narrower ceiling updates only the label.
  - Approving a wider ceiling or a different resource revokes the old grant (`revokeGrant`) and inserts a new row with a new id. A grant's client, audience and scope ceiling never change (B6).
- `findCoveringGrant(userId, clientId, resourcePath, scopes)`.
- `grantForLegacy(userId, clientId)`: resolves a NULL `grant_id`, which an old replica may write in the middle of a deploy.
- `listGrants(userId)`.
- `renameGrant(userId, id, label)`.
- `revokeGrant(userId | null, id): Promise<boolean>`. It deletes the row, which cascades to codes, tokens and device rows. Then it calls `recheckAccess({ grantId })`.
- `touchGrant(id)`.

**Schema: migration `0015_identity_authorizations`.**
- **`oauth_consents` (the grant).** It keeps its name, because a rename makes drizzle-kit prompt interactively. The Drizzle export is `oauthGrants = pgTable('oauth_consents', …)`. New columns:
  - `label text not null default ''` (empty means show the client name);
  - `resource_path text not null default '/mcp'`;
  - `last_used_at`.
- **Resource rule.** A request's `resource` must be `issuer` or `issuer + '/mcp'`. Primer stores the path (`'/'` or `'/mcp'`), and NULL means `'/mcp'`. A token for either path works on REST and on `/mcp`.
- **`grant_id uuid` → `oauth_consents(id)` on delete cascade.** The column is nullable and code always sets it.
  - Added to `oauth_authorization_codes` and `oauth_refresh_tokens` (both backfilled), to `oauth_access_tokens` (not backfilled: B9 drains these at the 1 h TTL), and to `device_authorizations`.
  - Also add `resource_path` on codes, refresh tokens and access tokens.
- **`oauth_consent_requests`** (new): `id uuid pk`, `csrf_hash text unique`, `session_id text → sessions on delete cascade`, `user_id`, `client_id`, `redirect_uri`, `code_challenge`, `state`, `requested text[]`, `resource_path`, `device_authorization_id uuid null`, `expires_at`, `consumed_at`.
- **`device_authorizations`** adds `client_id text null → oauth_clients`, `requested_scopes text[]`, `resource_path`, `grant_id` and `label`.
- **`rate_limit_buckets`** (new): `key text pk`, `count int`, `reset_at timestamptz`.
- **Provenance `jsonb` columns:**
  - `documents.created_via`, `updated_via`, `deleted_via`
  - `versions.created_via`
  - `threads.resolved_via`
  - `comments.via`, `comments.updated_via`
  - `events.via`
  - `document_collaborators.granted_via`
  - `external_shares.created_via`
- **Backfill (D15).**
  - `UPDATE api_tokens SET scopes = LEGACY_FULL_ACCESS WHERE scopes IS NULL`.
  - Append `documents:publish` to every row whose `scopes` contains `documents:write` and not `documents:publish`.
  - Each grant gets `label = client_name`, `resource_path = '/mcp'` and `scopes = expand(read, write, share)`.
  - Insert a grant for each `(user, client)` that has live refresh tokens but no consent row.
  - Set `grant_id` on refresh tokens and codes by `(user_id, client_id)`, with the same scopes.

---

## Part 1: identity PR (`identity/authorizations`, worktree `wt-id-base`)

**Lanes.** Task 1 runs first and alone. It pre-wires every shared file, and after it those files are frozen. A lane that needs a change to a frozen file stops and asks.

Frozen after Task 1:
- `db/schema.ts` and the migration
- `packages/api-types/**`
- `app.ts` and `index.ts` (all route registrations and middleware mounts)
- the `auth/scopes.ts` tables (`ROUTE_SCOPES`, `SESSION_ONLY`, `TOOL_SCOPES` keys)
- `PUBLIC_PATHS` in `middleware/auth.ts`
- `testing/setup.ts`
- the call sites in `routes/events.ts` (which pass `user`, not `user.id`, into `lib/events.ts`)

| Lane | Tasks | Owns |
|---|---|---|
| R (routes) | 2 → 3 | `lib/{events,permissions,provenance}.ts`, `routes/{upload,documents,threads,comments,collaborators,versions,externalShareAdmin,library,users,me}.ts`, `mcp/{tools,transport}.ts`, the `scopeMiddleware` body in `auth/scopes.ts`, `middleware/agentHeader.ts`, `notifications/mailgun.ts` |
| O (OAuth) | 4 → 5 → 6 → 7 | `auth/oauth/**`, `auth/revocation.ts` (new), `auth/bearer.ts`, `routes/events.ts` (the stream recheck only), `lib/dbRateLimit.ts`, `routes/device.ts` |
| S (settings + ops) | 8 → 9 → 10 | `routes/{tokens,tokenSummary,serviceTokens,authorizations}.ts`, `apps/web/src/{routes/settings-tokens.tsx,queries/tokens.ts}`, `apps/api/src/jobs/provision*.ts`, `apps/api/package.json`, `docs/**`, `.changeset/*`, `plugins/**` |
| C (CLI) | 11 | `apps/mcp/**` |

Task 12 runs after all lanes have merged back.

### Task 1: Schema spine, scope table, provenance, grants and resolvers (serial)

D4, D6, D15, B2, B5 (bearer never falls back to the cookie), B9, B10.

**Files:**
- Create:
  - `packages/api-types/src/{scopes,provenance}.ts`
  - `apps/api/src/lib/provenance.ts`
  - `apps/api/src/auth/oauth/grants.ts`
  - `apps/api/drizzle/0015_identity_authorizations.sql`
  - `drizzle/meta/0015_snapshot.json`
  - stubs: `routes/authorizations.ts`, `auth/oauth/device.ts`, `auth/revocation.ts` (`recheckAccess`, `watchAccess`, `startAccessListener`), `jobs/provision.ts`, `middleware/agentHeader.ts`, each exporting a no-op
- Modify:
  - `db/schema.ts`
  - `packages/api-types/src/index.ts`: re-export the new files; add `via` to `CommentDTO` and `EventRowDTO` and `resolvedVia` to the thread DTO; add `AuthorizationSummary`, `AuthorizationsListResponse` and `RenameAuthorizationRequest`
  - `app.ts`: the types, every registration and the middleware mount
  - `index.ts`: start the access listener
  - `auth/bearer.ts`: set `via` with `keyProvenance`, and `tokenScopes = normalizeStoredScopes(row.scopes, 'api_key')`. `normalizeStoredScopes` lives in `auth/scopes.ts`, and the OAuth resolver and the refresh path use it too.
  - `auth/bearer.ts` `composeResolvers`: a request that carries `Authorization: Bearer primer_*` resolves only through the bearer resolvers, and a miss is 401 (B5).
  - `auth/oauth/bearer.ts`:
    - join `oauth_consents` by `grant_id`;
    - scopes = grant scopes ∩ token scopes;
    - `via = grantProvenance`;
    - a NULL `grant_id` gets the D15 set, with `via.kind = 'oauth_grant'`, `authId = null` and `label = client_name`.
  - `auth/resolver.ts` and `auth/session.ts`: `sessionProvenance`.
  - `auth/oauth/{authorize,token}.ts`, the minimal wiring:
    - the consent upsert calls `createGrant` (label = client name, scopes = `expandConsent(scope)`);
    - the code row carries `grant_id`;
    - `issueTokens({ grantId, … })`;
    - the response `scope` = the `describeScopes(...).bundles` joined with spaces.
  - `auth/scopes.ts`, the final tables:
    - **`ROUTE_SCOPES`** adds:
      - `DELETE /api/documents/:docId` and `POST …/restore` → `documents:delete`;
      - every `external-share` route → `documents:share_external`;
      - `GET /api/authorizations` and `DELETE /api/authorizations/:kind/:id` → `null` (the handler limits a bearer to its own credential);
      - `DELETE /api/tokens/:id` → `null` (the same self-only rule, which keeps CLI logout working).
    - **`NOT_GRANTABLE` becomes `SESSION_ONLY`**: folders, `GET` and `POST /api/tokens`, `PATCH /api/authorizations/:kind/:id`, `GET /oauth/device`, device pending/approve/deny, `/api/service-tokens*`, `GET /api/admin/stats` and `POST /auth/logout`.
    - **`TOOL_SCOPES`** keys stay. Task 3 adds argument checks inside the tools.
  - `middleware/auth.ts` `PUBLIC_PATHS` adds `/oauth/device_authorization` and `/oauth/device/consent`.
  - `testing/setup.ts` truncates `rate_limit_buckets`, `oauth_consent_requests`, `oauth_consents`, the `oauth_*_tokens` tables and `api_tokens`.
  - `routes/events.ts`: change the call sites to pass `user`, and change `lib/events.ts` `insertEventBatch(documentId, author: AuthUser, events)` in the same step (the body still writes `author.id`).
  - `app.ts`: `registerEventRoutes(app, { resolver })`.
  - `auth/resolver.ts`: the Okta resolver skips the sliding refresh when `validateOnly` is set, as c1 does (`git show 5ed5fab:apps/api/src/auth/resolver.ts:80`). Task 5 needs this.
  - `routes/tokenSummary.ts` `revokeTokenForUser` and `auth/oauth/revoke.ts` call the `recheckAccess` stub (`{ credentialHash }`), which Task 5 fills.
  - `db/migrations.upgrade.test.ts` does not exist on master. Port it from c1 (`git show 5ed5fab:apps/api/src/db/migrations.upgrade.test.ts`), keeping `MASTER_LAST_MIGRATION = '0014_api_token_scopes'` and dropping its agent assertions. Derive the scratch DB name from `DATABASE_URL_TEST`. Task 14 lists this file as a merge conflict.
  - Write `0015_identity_authorizations.sql` to be re-runnable: `IF NOT EXISTS` on every DDL statement, and `DO` guards on the backfill. Task 14's repair runs it again.

- [ ] **Step 1: Generate the migration.** Edit `schema.ts` with no renames and no paired drop-and-add, so drizzle-kit does not prompt. Run `pnpm --filter @primer/api db:generate --name identity_authorizations` and hand-append the backfill. Set the journal `when` to `1795036339000`. If drizzle-kit prompts anyway, stop and report.
- [ ] **Step 2: Write the failing tests.**
  - **`migrations.upgrade.test.ts`.** It migrates a master DB to 0014. Seed:
    - an unscoped device PAT;
    - a padd-shaped key (`documents:read,documents:write,events:write,collaborators:manage,users:read`);
    - a `service-claude` scoped key (`documents:read,documents:write`);
    - an OAuth consent with an access token and a refresh family;
    - one document per uploader.

    Then run the full migrations and assert:
    - **"no credential widens beyond D15".**
      - The PAT has exactly `LEGACY_FULL_ACCESS`.
      - padd has its five scopes plus `documents:publish`.
      - `service-claude` has `documents:read,documents:write,documents:publish`.
      - The OAuth grant has the seven D15 scopes.
      - No row holds `decide`.
    - **"no document stranded".** Each uploader's migrated credential gets `GET /api/documents/:id` → `myRole === 'owner'`.
    - **"pre-cutover refresh still works".** The seeded refresh token refreshes. The new token works on `/api/me` and `POST /mcp`, with `scope === 'read write share'`.
    - **"rows written by an old replica after the migration"**: insert an `api_tokens` row with `scopes = NULL` and set a consent's scopes to `'["primer"]'`. The key resolves with `LEGACY_FULL_ACCESS`, and the grant resolves with the D15 set.
  - **`bearer.test.ts` "invalid bearer never falls back to the session".** A revoked PAT plus a valid `primer_sid` cookie on `/api/me` → 401.
  - **`scopes.test.ts`.**
    - The bundles partition the fine scopes.
    - `expandConsent('primer')` = the D15 seven.
    - Every registered route sits in exactly one of `ROUTE_SCOPES` or `SESSION_ONLY`.
    - Every `TOOL_NAMES` entry has a `TOOL_SCOPES` value.
- [ ] **Step 3: Run the tests and see them fail.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/db/migrations.upgrade.test.ts src/auth`
- [ ] **Step 4: Implement.** Run `tsc`, the full API suite, and `db:generate`. Expected: green, and `db:generate` prints "No schema changes".
- [ ] **Step 5: Commit.** `feat(api)!: scoped authorizations schema, scope bundles and write provenance (migration 0015)`

### Task 2: Write provenance, events API, Primer-Agent header, comment edits (lane R)

D2, D3, D8, B3, B4, B5.

**Files:**
- Modify:
  - `routes/upload.ts`, `routes/versions.ts`: `created_via`.
  - `routes/documents.ts`: PATCH sets `updated_via`; delete and restore set `deleted_via`.
  - `routes/threads.ts`: `resolved_via`.
  - `routes/comments.ts`:
    - an insert sets `via`; PATCH, DELETE and restore set `updated_via`;
    - the author check at `:323`, `:384` and `:414` becomes `mayEditComment`.
  - `lib/events.ts`: `insertEventBatch(documentId, author: AuthUser, events)` writes `via`, and `EventRowDTO.via` is returned on list and stream.
  - `routes/collaborators.ts`: `granted_via`.
  - `routes/externalShareAdmin.ts`: `created_via`.
  - Every comment, thread and event DTO builder: `authorDisplayName = actorLabel(name, via)`.
  - `mcp/tools.ts`: formatting.
  - `notifications/mailgun.ts`: actor = `actorLabel`, escaped.
  - Fill `middleware/agentHeader.ts`.

**Interfaces:**
- **`agentHeaderMiddleware`** parses `Primer-Agent: <id>; label="<label>"`.
  - `id` must match `/^[A-Za-z0-9._:-]{1,64}$/`.
  - `label` goes through `sanitizeLabel` and must be 1-64 characters.
  - Exactly one header value is allowed.
  - It sets `user.via.agent`, and nothing else reads the header.
  - It answers 400 `invalid_agent_header` when the header is malformed, when the request is not a bearer request, or when the path is `/oauth/*`.
- **`mayEditComment(user, comment: { authorId, via })`** is true when `comment.authorId === user.id` and one of these holds:
  - the request is a session;
  - `user.via` holds `decide`;
  - `user.via.authId !== null && comment.via?.authId === user.via.authId`. A grant-less legacy OAuth token has `authId: null` and must never match a session comment.

- [ ] **Step 1: Write the failing tests.**
  - **`middleware/agentHeader.test.ts`.**
    - A key labelled "padd" with `Primer-Agent: researcher; label="Researcher"` posts an event. The event row's `via.agent.id` is `researcher`, and the comment DTO `authorDisplayName === 'Researcher (via Mock User, padd)'`.
    - A session sending the header → 400.
    - Two header values → 400.
    - Label `Re‮searcher<script>` is stored as `Researcher<script>`, and the email HTML contains `&lt;script&gt;`.
  - **`comments.test.ts` "an authorization edits only its own comments".**
    - The principal posts a comment through a session.
    - PATCH through a key without `decide` → 403.
    - With `decide` → 200.
    - A comment the key itself wrote → 200.
    - A session editing the principal's key-written comment → 200.
    - A legacy access token with no `grant_id` editing a session comment → 403.
  - **`events.test.ts` "own_act on the events API".**
    - Through a session: `via.ownAct === true`.
    - Through a key without `decide`: `false`, with `via.authId` = the key id and `via.label` = the key name.
    - Through a key with `decide`: `true`.
    - Renaming the key leaves the old row's label unchanged.
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/middleware src/routes/comments.test.ts src/routes/events.test.ts`, then the full suite.
- [ ] **Step 3: Commit.** `feat(api): record which authorization made each write; agent labels`

### Task 3: Per-operation scope checks and `visibility` on create (lane R)

D4, D7, D18, B1.

**Files:**
- Modify:
  - `auth/scopes.ts`: the `scopeMiddleware` body.
    - Every bearer gets 403 `session_required` on a `SESSION_ONLY` route.
    - Otherwise the route scope must be present.
    - A missing scope gets 403 `{ error: 'insufficient_scope', scope: bundleOf(s) }` plus `WWW-Authenticate: Bearer error="insufficient_scope", scope="<bundle>"`.
  - `routes/upload.ts`: read the form field `visibility`.
  - `mcp/tools.ts`: `primer_create_document` gains `visibility?: 'org' | 'private'`, with its schema and description.
  - `routes/documents.ts`:
    - PATCH to `org` needs `documents:publish`; to `private` it needs `documents:write`.
    - Restore needs `documents:delete`, plus `documents:share_external` when an active external share would come back. Check that inside the restore transaction after `SELECT … FOR UPDATE`.
  - `routes/collaborators.ts`: adding by email also needs `users:read`.
  - `routes/externalShareAdmin.ts`: covered by the route table; no handler change.

**Interfaces:**
- **`hasScope(c, s): boolean`**: true for every session.
- **`resolveCreateVisibility(user, requested?: 'org' | 'private'): 'org' | 'private' | { missing: ApiTokenScope }`.**
  - A session gets `requested ?? 'org'`, which is master's UI default.
  - An authorization gets `requested ?? 'private'`.
  - An authorization asking for `'org'` needs `documents:publish`.

- [ ] **Step 1: Write the failing tests.**
  - **`documents.test.ts` "private by default, org on request".**
    - A grant with `read write share` uploads without `visibility` → private.
    - The same with `visibility=org` → org.
    - A grant with only `read write` and `visibility=org` → 403 `scope:"share"`, with the header.
    - A session uploads without the field → org.
    - PATCH to org with `write` only → 403. PATCH to private → 200.
  - **`documents.test.ts` "restore with an external share".** A key with `delete` but not `share_external` → 403, and the document stays deleted. With both → 200.
  - **`collaborators.test.ts`.** Adding by email without `users:read` → 403.
  - **`scopes.test.ts`.** A key holding `FULL_ACCESS` gets 403 `session_required` on each `SESSION_ONLY` route. `DELETE /api/tokens/:other` → 404, and `DELETE /api/tokens/:self` → 200.
  - **`tools.test.ts`.** `primer_create_document` with `visibility:'org'` and no `documents:publish` → tool error `insufficient_scope`. With it → org.
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/auth/scopes.test.ts src/routes src/mcp`
- [ ] **Step 3: Commit.** `feat(api): grantable owner actions, argument scope checks, visibility on create`

### Task 4: Consent page, consent transaction and refresh (lane O)

D5, D6, B6.

**Files:**
- Create: `apps/api/src/auth/oauth/consentPage.ts`.
- Modify: `auth/oauth/authorize.ts`, `auth/oauth/token.ts`, `auth/oauth/revoke.ts`, `auth/oauth/metadata.ts`.

**Interfaces:**
- **`renderConsent(c, { clientName, requested: ConsentScope[], account: { email, displayName }, csrf, unverifiedLabel: boolean, hidden })`** renders:
  - one checkbox per requested bundle, with `read`, `write` and `share` ticked;
  - a "Full access" switch, shown only when the client requested every bundle;
  - the label input, prefilled with the client name;
  - the signed-in account;
  - every string escaped.
- **`GET /oauth/authorize`.**
  - If `findCoveringGrant` matches, mint the code at once.
  - Otherwise insert an `oauth_consent_requests` row (10 minutes) bound to the session id, and render the page.
- **`POST /oauth/consent`.**
  - Consume the request row atomically: `csrf_hash`, `consumed_at IS NULL`, the same session, not expired.
  - The ticked bundles must be a subset of the requested ones.
  - Then `createGrant` and the code.
- **Refresh.**
  - Lock the grant row (`SELECT … FOR UPDATE`) before the rotation and reuse checks.
  - Reuse calls `revokeGrant`.
  - Scopes come from the grant.
- **`/oauth/revoke`.** Any token calls `revokeGrant` on its grant.
- **Metadata.**
  - `scopes_supported: [...CONSENT_SCOPES, 'primer']`.
  - `grant_types_supported` adds the device code grant type.
  - Add `device_authorization_endpoint`.

- [ ] **Step 1: Write the failing tests** in `auth/oauth/authorize.test.ts` and `e2e.test.ts`.
  - **"consent transaction is single-use and session-bound."** A second submit fails. Another session's cookie fails. An added unrequested scope fails.
  - **"an existing grant skips the prompt only within its ceiling."**
  - **"refresh never widens."** A `read` grant refreshes to `scope === 'read'`. Approving `read write` for the same client gives a new grant id, and the old refresh token then gets `invalid_grant`.
  - **"refresh reuse revokes the grant."** After a replay, the live access token gets 401.
  - **"claude.ai connector e2e"** (the auth-code end-to-end test):
    1. DCR with `https://claude.ai/api/mcp/auth_callback`.
    2. `authorize?scope=primer&resource=<issuer>/mcp`.
    3. Consent with the defaults, label "Claude".
    4. Token exchange, with `scope === 'read write share'`.
    5. `POST /mcp tools/list`.
    6. `primer_create_document` → private.
    7. `primer_create_document` with `visibility:'org'` → org.
    8. `DELETE /api/documents/:id` → 403 `scope="delete"`.
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/auth/oauth`
- [ ] **Step 3: Commit.** `feat(api): scoped OAuth grants with a CSRF-bound consent page`

### Task 5: Revocation by grant across replicas (lane O)

D6, B8.

**Files:**
- Modify:
  - `auth/revocation.ts`. Port it from c1 (`git show 5ed5fab:apps/api/src/auth/revocation.ts`) so the c1 merge is close to trivial. Then add:
    - `AccessMatch` adds `{ grantId }`, and `AccessKey` adds `grantId?`.
    - `recheckAccess` also runs `pg_notify('primer_access', json)`.
    - `startAccessListener(): () => void` LISTENs, reconnects with backoff (1 s up to 30 s), and rechecks every local watcher when it reconnects.
  - `routes/events.ts`, the SSE stream only:
    - register `watchAccess({ userId, grantId, credentialHash }, …)`;
    - on a recheck, and on every keepalive tick, re-resolve the credential with `stillResolves` and shut down when it fails.

- [ ] **Step 1: Write the failing test** `auth/revocation.crossReplica.test.ts`, in the style of master's events tests.
  - Open `GET /api/documents/:id/events/stream` with a grant's access token, with the keepalive at 25 s and `startAccessListener()` running.
  - Through a separate `postgres()` client, run `DELETE FROM oauth_consents WHERE id = $1` and then `SELECT pg_notify('primer_access', '{"grantId":"…"}')`. Never call `recheckAccess` in-process.
  - Expect the stream to close within 2 s.
  - Second case: with the listener stopped, the stream closes on the next keepalive tick (`EVENTS_SSE_KEEPALIVE_MS=200`).
- [ ] **Step 2: Run the test, see it fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/auth/revocation.crossReplica.test.ts src/routes/events.stream-recheck.test.ts`
- [ ] **Step 3: Commit.** `feat(api): revoke a grant on every replica through Postgres NOTIFY`

### Task 6: RFC 8628 device grant (lane O)

D9, D11, B7.

**Files:**
- Fill `auth/oauth/device.ts`.
- Create `lib/dbRateLimit.ts`.
- Modify:
  - `auth/oauth/register.ts`: allow grant types `urn:ietf:params:oauth:grant-type:device_code` and `refresh_token`, with no `redirect_uris`.
  - `auth/oauth/token.ts`: the device code branch.
  - `routes/device.ts`: kept for the rollout, but it now mints keys with `scopes = LEGACY_FULL_ACCESS`, because no unscoped path is left.

**Interfaces:**
- **`POST /oauth/device_authorization`** takes form fields `client_id`, `scope?`, `resource?` and `client_label?`. It returns `{ device_code, user_code, verification_uri: <issuer>/oauth/device, verification_uri_complete, expires_in: 600, interval: 5 }`.
- **`GET /oauth/device?user_code=`.**
  - Requires a session.
  - `dbRateLimit.hit('device-code:' + userId, 10, 600)` limits attempts; over the limit → 429.
  - Renders `renderConsent` with `unverifiedLabel: true`.
- **`POST /oauth/device/consent`** uses the same consent-request row.
- **The device code grant on `/oauth/token`.**
  - `client_id` must equal the row's client.
  - The code is one-use: `UPDATE … SET status = 'consumed' WHERE status = 'approved' RETURNING`.
  - `slow_down` adds 5 s to the stored interval.
  - Errors: `authorization_pending`, `access_denied`, `expired_token`.
  - Success returns the access token, the rotating refresh token, `scope` and `expires_in`.
- **`dbRateLimit.hit(key, limit, windowSec): Promise<boolean>`** is an atomic upsert.

- [ ] **Step 1: Write the failing tests** `auth/oauth/device.e2e.test.ts`.
  - **"device grant end to end".**
    1. DCR a device client.
    2. `device_authorization` with `scope=read write`.
    3. Poll → `authorization_pending`.
    4. Poll again within 5 s → `slow_down`.
    5. The session's page shows the account email and the word "unverified".
    6. Approve with label "laptop".
    7. Poll → tokens with `scope:'read write'`.
    8. A second redemption → `invalid_grant`.
    9. Another `client_id` → `invalid_client`.
    10. `listGrants` shows "laptop".
    11. `revokeGrant` → refresh fails.
  - **"user-code guessing is limited across replicas".** 11 wrong codes from two app instances → the 11th gets 429.
  - **`routes/device.test.ts` (master).** It still passes, and the minted key has `LEGACY_FULL_ACCESS`.
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/auth/oauth/device.e2e.test.ts src/routes/device.test.ts`
- [ ] **Step 3: Commit.** `feat(api): OAuth 2.0 device authorization grant`

### Task 7: Audience binding (lane O)

D10, B6.

**Files:**
- Modify: `auth/oauth/{authorize,token,device}.ts` and `auth/oauth/bearer.ts`.

**Interfaces:**
- **`resourcePath(issuer, raw?: string): '/' | '/mcp' | null`.**
  - Absent → `'/mcp'`.
  - Any other value → `invalid_target`: a redirect from authorize, JSON 400 from token and device.
  - The path is stored on the request row, the code and the grant.
- **Exchange and refresh** reject a `resource` whose path differs from the grant's.

- [ ] **Step 1: Write the failing tests** in `e2e.test.ts`.
  - **"resource outside Primer"**: authorize with `resource=https://evil.test` → `error=invalid_target`.
  - **"audience fixed on refresh"**: refresh with `resource=<issuer>` on a `/mcp` grant → 400 `invalid_target`.
  - **"an /mcp token works on REST"**: `/api/me` → 200.
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/auth/oauth`
- [ ] **Step 3: Commit.** `feat(api): bind OAuth tokens to Primer's resource`

### Task 8: Grants and keys in one settings list (lane S)

D6.

**Files:**
- Fill `routes/authorizations.ts`.
- Modify:
  - `routes/tokenSummary.ts`:
    - new keys default to `expires_at = now + 90 days` (the body may send `expiresAt`, and `null` means never);
    - scopes are required and come from the bundles;
    - a "Full access" key gets `FULL_ACCESS`.
  - `routes/tokens.ts`.
  - `routes/serviceTokens.ts`: unchanged rules, but now `expiresAt` is optional with no default.
  - `apps/web/src/routes/settings-tokens.tsx`:
    - one list with columns label, scopes (bundles and extras), created, last used, expiry, rename and revoke;
    - the create form has bundle checkboxes, the Full access switch and an expiry select (90 days default, 30 days, 1 year, never);
    - remove the "Tokens never expire" copy.
  - `apps/web/src/queries/tokens.ts`.

**Interfaces:**
- **`GET /api/authorizations`** returns `{ authorizations: AuthorizationSummary[] }`, where `AuthorizationSummary = { kind: 'api_key' | 'oauth_grant'; id; label; scopes: ApiTokenScope[]; createdAt; lastUsedAt; expiresAt; clientName? }`.
- **`PATCH /api/authorizations/:kind/:id { label }`** is session-only.
- **`DELETE /api/authorizations/:kind/:id`.** A bearer may revoke itself only.

- [ ] **Step 1: Write the failing test** `routes/authorizations.test.ts`.
  - A key and a grant both appear in the list.
  - Renaming the grant shows the new label, while old events keep the old one.
  - Revoking the grant → its access token gets 401.
  - A bearer revoking another authorization → 403.
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/routes/authorizations.test.ts` and `~/.local/bin/tmo 600 pnpm --filter @primer/web exec vitest run`
- [ ] **Step 3: Commit.** `feat(api,web): list, rename and revoke grants and keys together`

### Task 9: `primer provision` and the Claude Tag runbook (lane S)

D13, D14, D16, D17, B9.

**Files:**
- Create:
  - `apps/api/src/jobs/provision.ts` (filling the stub)
  - `apps/api/src/jobs/provision-cli.ts`
  - `apps/api/src/jobs/provision.test.ts`
  - `docs/operations/provision.md`
- Modify: `apps/api/package.json` (add `"provision": "tsx src/jobs/provision-cli.ts"`).

**Interfaces:**
- **`provision(spec: ProvisionSpec): Promise<{ principalId; keyId?; changed: boolean }>`**, with:

  ```ts
  ProvisionSpec = {
    principal:
      | { issuer: string; subject: string; email: string; name: string }
      | { service: string; email: string; name: string };
    key?: {
      sha256: string;
      prefix: string;
      label: string;
      scopes: ConsentScope[] | 'full';
      expiresAt?: string | null;
    };
  }
  ```
- **Principal.** `issuer` must equal `OKTA_ISSUER`, and the principal id is `subject`. That is how `/auth/callback` keys users, and D17 makes AidenHQ emit the existing id. A `service` id is used as given, for example `service-claude`.
- **Key.** It is ensured by `token_hash`. A matching row gets its scopes, label and expiry set to the spec. A revoked hash throws.
- **`'full'`** = `FULL_ACCESS`, including `decide`.
- **CLI.** `pnpm --filter @primer/api provision --spec <file.json>` prints JSON and exits non-zero on error.

- [ ] **Step 1: Write the failing test.**
  - Provisioning twice gives the same ids, with `changed=false` the second time.
  - The provisioned key resolves with `expand(read, write, share)`.
  - Uploading with `visibility=org` → org.
  - A revoked hash → throws.
  - A foreign issuer → throws.
  - **"(issuer, sub) maps to an existing principal".** A `users` row `proxy:u_abc` that owns a document is provisioned with `subject:'proxy:u_abc'` and keeps its id. A mock-OIDC callback with `sub:'proxy:u_abc'` signs in as that user, and the user's role on the document is owner.
- [ ] **Step 2: Run the test, see it fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/jobs/provision.test.ts`
- [ ] **Step 3: Write `docs/operations/provision.md`.** It covers:
  - **The AidenHQ bundle call.**
  - **The bundle upgrade gate (B9).** Upgrade once the bundle's OIDC issuer emits existing ids as `sub` and its subscriber reads `via`.
  - **The dated Claude Tag runbook.** `service-claude` stays in place and needs no ownership move:
    1. Provision a `read write share` key.
    2. Switch Claude Tag to it, sending `visibility: org`.
    3. Verify org publishing.
    4. Revoke the old service tokens through `/api/service-tokens`.
    5. Remove those routes in a follow-up PR.
  - **padd**: send `visibility: org` before cutover.
- [ ] **Step 4: Commit.** `feat(api): declarative provisioning of principals and scoped keys`

### Task 10: Docs and changesets (lane S)

**Files:**
- Add:
  - `.changeset/identity-authorizations.md`: `@primer/api` minor, `@primer/web` minor, `@polygonlabs/primer-api-types` minor.
  - `.changeset/plugin-visibility.md`: `@polygonlabs/plugin-primer` patch.
- Modify:
  - `plugins/primer/skills/primer/{SKILL.md,reference.md}`: scopes, `visibility` on create (private by default; `org` when the person asks or the document is clearly for the team), and `Primer-Agent`.
  - `README.md`: the API token and OAuth sections.
  - `docs/` pages that describe unscoped tokens.

- [ ] **Step 1: Check.**
  - `grep -rn "unrestricted\|never expire" apps/web/src docs README.md` is clean.
  - `~/.local/bin/tmo 600 pnpm codegen-drift-check` passes.
- [ ] **Step 2: Commit.** `docs: authorizations, scopes and visibility on create`

### Task 11: The stdio CLI and plugin MCP server (lane C)

D9, D18, B7.

**Files:**
- Modify:
  - `apps/mcp/src/deviceLogin.ts`.
    - Register a client once (DCR) and cache it.
    - POST form data to `/oauth/device_authorization` with `scope=read write share`.
    - Poll `/oauth/token`, parse snake_case, honour `interval`, and add 5 s on each `slow_down`.
    - Fall back to `/api/device/*` on a 404 from an older server. Both login paths ship first.
  - `apps/mcp/src/tokenStore.ts`.
    - The entry adds `{ refreshToken?, accessExpiresAt?, clientId?, kind: 'pat' | 'oauth' }`.
    - Refreshes are serialised with an `O_EXCL` lock file (`<store>.lock`, stale after 10 s) and written atomically.
  - `apps/mcp/src/index.ts`: `clientBuilder` refreshes when less than 60 s remains.
  - `apps/mcp/src/tools.ts`.
    - `primer_login` returns only `verification_uri` and `user_code`, never `device_code`.
    - `primer_logout` revokes through `/oauth/revoke`, or through `DELETE /api/tokens/:id` for a PAT.
    - `primer_create_document` gains `visibility?: 'org' | 'private'`.
  - `apps/mcp/src/client.ts`: send `visibility` in the upload form.
- Add `.changeset/mcp-device-grant.md`: `@polygonlabs/primer-mcp` minor.

- [ ] **Step 1: Write the failing tests.**
  - "slow_down adds 5 s each time".
  - "falls back to /api/device on 404".
  - "two concurrent callers refresh once".
  - "primer_login output never contains device_code".
  - "create sends visibility".
- [ ] **Step 2: Run the tests, see them fail, implement, run again.**
  `~/.local/bin/tmo 600 pnpm --filter @polygonlabs/primer-mcp exec vitest run`
- [ ] **Step 3: Commit.** `feat(mcp): device grant login, refresh tokens, visibility on create`

### Task 12: Cross-cutting proofs, then push the base PR (serial, after the lanes)

B1, B2, B3.

**Files:**
- Create:
  - `apps/api/src/test/capabilityEquivalence.test.ts`
  - `apps/api/src/test/provenanceCoverage.test.ts`

- [ ] **Step 1: Write `capabilityEquivalence.test.ts`.**
  - **Rows**: four migrated credentials, namely the unscoped PAT, padd's key, `service-claude`'s key and the OAuth grant.
  - **Operations**:
    - create without visibility;
    - create with `visibility=org`;
    - narrow to private;
    - widen to org;
    - add a collaborator by email;
    - edit the principal's session comment;
    - delete;
    - external share;
    - folders;
    - `DELETE /api/tokens/:self`.
  - **Expected**: master's outcome as literals, except these declared differences:
    - every authorization creates private without `visibility` (D7);
    - every key holding `documents:write` may widen to org (D15);
    - OAuth cannot delete or share externally (D15);
    - the PAT loses folders and token listing (B1);
    - no row may edit a session comment without `decide` (B4, B10).
- [ ] **Step 2: Write `provenanceCoverage.test.ts`.** A `COVERED` map lists every non-GET `ROUTE_SCOPES` row and every write tool, each with the column it checks. The test drives each one through a key and asserts the column holds the expected `kind` and `authId`. It fails when a write route is missing from the map.
- [ ] **Step 3: Run everything.**
  - `~/.local/bin/tmo 600 pnpm -r test`
  - `tsc`
  - `db:generate` (no changes)
- [ ] **Step 4: Review and push.** Run the Codex review with `--base origin/master`, fix its findings, push `identity/authorizations`, and open the PR against `master`.

### Task 13 (gated: a separate PR after the CLI release has rolled out): old device endpoints answer with an upgrade message

D9, B7.

- [ ] **Change the old endpoints.** `POST /api/device/authorize` and `POST /api/device/token` answer 410 with:
  `{ error: 'upgrade_required', message: 'This Primer uses the standard OAuth device login. Update the Primer MCP server: npx -y @polygonlabs/primer-mcp@latest login' }`

  primer-mcp 1.3.1 prints `message` (`apps/mcp/src/deviceLogin.ts:127-131`).
- [ ] **Delete** the web `/device` page and its queries.
- [ ] **Add a test**: `device.test.ts` "old endpoints answer upgrade_required".
- [ ] **Add a changeset**: `@primer/api` patch.

---

## Part 2: c1 adaptation (`id/c1`, worktree `wt-id-c1`)

### Task 14: Merge the identity PR into c1, then renumber the migrations

**Files:** `apps/api/drizzle/**`, `apps/api/src/db/identityRepair.ts` (new), `apps/api/src/db/migrate.ts`.

- [ ] **Step 1: Merge.**
  `git -C wt-id-c1 merge identity/authorizations`

  Resolve these conflicts by keeping base's identity model and c1's features:
  - `auth/{scopes,bearer,resolver,session,revocation}.ts`
  - `auth/oauth/{bearer,authorize,token,routes,register}.ts`
  - `app.ts`, `index.ts`, `db/schema.ts`, `packages/api-types/src/index.ts`
  - `mcp/tools.ts`, `routes/{documents,threads,comments,collaborators,events,upload,tokens,tokenSummary}.ts`
  - `lib/events.ts`, `testing/setup.ts`
  - `apps/web/src/routes/settings-tokens.tsx`, `queries/tokens.ts`

  Also `db/migrations.upgrade.test.ts`: base ported it and c1 extended it, so merge both versions' assertions.

  Resolution rules:
  - c1 moved create into `lib/publish.ts`: carry base's `resolveCreateVisibility` and `created_via` there.
  - c1 deleted `routes/serviceTokens.ts`: keep base's copy (D14), together with its web section.
  - `revocation.ts`: keep c1's version and add base's `grantId` and NOTIFY.
- [ ] **Step 2: Migrations.**
  - Rename `0015_threads_across_versions` → `0016_threads_across_versions` and `0016_version_originals` → `0017_version_originals`, in both the SQL files and the journal tags. Keep their `when` values.
  - Delete `0017_agent_identities.sql` and its snapshot.
  - Update the old tag names wherever they appear outside the drizzle folder (`grep -rln "0015_threads_across_versions\|0016_version_originals" --exclude-dir=node_modules .`). Today that is only `docs/superpowers/plans/2026-11-30-chunk1-stateless-primer.md`.
  - In the journal: idx 15 is base's identity migration, then idx 16 and 17.
  - Regenerate snapshots 0016 and 0017 with a scratchpad script (not committed). It applies each c1 migration's table delta to base's `0015_snapshot.json` and chains the `prevId`s. The old snapshots come from `git show 5ed5fab:apps/api/drizzle/meta/`.
  - Verify: `db:generate` prints "No schema changes".
- [ ] **Step 3: Add the forward repair for databases that ran the old chain (B9).**
  - **Why.** Dev and staging databases on #193, and AidenHQ's pinned fork, have a last-applied `when` above base's `1795036339000`. Drizzle therefore skips base's 0015 on them.
  - **What.** `db/identityRepair.ts` exports `repairIdentitySchema(sql)`, and `migrate.ts` runs it after drizzle. Each step is guarded so it is a no-op on a clean database:
    1. If `users.kind` exists, convert the agent rows first, so the 0015 backfill never widens an agent token to `LEGACY_FULL_ACCESS`:
       - re-point `documents.uploader_id`, `comments.author_id`, `events.author_id` and `threads.resolved_by` to the person;
       - set `via`/`created_via` to `{"kind":"api_key","authId":null,"label":<agent name>,"ownAct":false}`;
       - move the agent's `api_tokens` to the person, with `scopes = COALESCE(scopes, <six pre-existing fine scopes>)`;
       - drop the agent's collaborator rows;
       - delete the agent rows;
       - drop `users.kind` and `users.via_user_id`.

       Do not un-revoke `service-claude`'s tokens. The runbook re-provisions them.
    2. If `oauth_consents.label` is missing, run base's re-runnable 0015 SQL.
  - **Later.** c2 and c3 add their in-place columns to this list. Delete the file once no such database remains.
- [ ] **Step 4: Test the repair.** `db/identityRepair.test.ts` takes a scratch DB through the old chain (fixtures from `git show 5ed5fab:apps/api/drizzle/`) and seeds an agent row that has a NULL-scoped token and a document. After `migrate`, assert:
  - the document's uploader is the person;
  - the token belongs to the person with the six scopes;
  - `users.kind` is gone;
  - `oauth_consents.label` exists.
- [ ] **Step 5: Run `tsc` and the API suite.** Expect failures only in agent code, which Task 15 removes. Then commit the merge as `Merge identity/authorizations into id/c1`.

### Task 15: Remove agent rows and proxy mode from c1

D1, D12.

**Files:**
- Delete:
  - `routes/agents.ts` (+ test)
  - `auth/agents.ts`
  - `auth/proxy.ts` (+ test)
  - `auth/oauth/agentBoundary.test.ts`
  - `test/agentTokenFlow.test.ts`
  - `.changeset/proxy-auth-self-host.md`
  - `.changeset/proxy-max-token-age-validation.md`
  - `.changeset/agent-uploads-private.md`
- Modify:
  - **Kind logic and helpers.**
    - Remove `ensureOAuthAgent`.
    - Remove every `kind`/`viaUserId` read. The list is in `grep -rn "\.kind\b\|viaUserId\|via_user_id" apps/api/src`, including `lib/permissions.ts:25-79`, `lib/publish.ts:157`, `routes/documents.ts:164`, `routes/threads.ts:505-578` (the thread rule; resolve needs `comments:write` only), `routes/comments.ts:296-302`, `routes/collaborators.ts:199-204`, `routes/users.ts:21,81`, `routes/me.ts:16-18`, `lib/events.ts:122-129,355-362,727`, `mcp/tools.ts:582-663,820` and `notifications/mailgun.ts:203-243`.
    - Delete `isAgentOf`, `isSelfOrAgentOf`, `libraryOwnerId` and `ownerPersonOf`.
    - In `lib/actors.ts`, keep only `sanitizeLabel`.
  - **Proxy mode.**
    - `index.ts`: `AUTH_MODE` accepts `mock` or `okta`. `proxy` exits with: "AUTH_MODE=proxy was removed; sign-in is OIDC (AUTH_MODE=okta, OKTA_ISSUER may be any OIDC issuer). See docs/self-host.md."
    - Remove the proxy wiring from `app.ts`, `routes/auth.ts:8,85-90`, `middleware/auth.ts:73-79,111`, `auth/oauth/{routes,authorize}.ts` and `auth/revocation.ts:24`.
    - `auth/okta.ts`: rename the types to `Oidc*`. The env names stay.
  - **Web**: the Agents section in `settings-tokens.tsx:362-458` and `queries/tokens.ts:56-120`.
  - **api-types**: `ActorKind`, `Agent*`, `MeResponse.kind/viaUserId` and `CommentDTO.authorKind/authorVia`.
  - **Docs.**
    - `docs/self-host.md`: rewrite for OIDC plus `primer provision`.
    - `README.md:152,161,198`.
    - `docker-compose.selfhost.yml:30-48`, `.env.selfhost.example:6-13`, `.env.example:17-22`.
    - `docs/design/collaboration.md:137` and `collaboration-plan.md:24,102,480`.
    - `docs/superpowers/plans/2026-11-30-chunk1-stateless-primer.md:5,20,39,76-90`: proxy sign-in is no longer in chunk 1; Task 2 now points at this plan.
    - `docs/superpowers/specs/2026-11-30-live-docs-service-design.md:169`.
  - **Changesets.** Rewrite `agents-and-one-publish-path.md` as "one publish path" and `collaborator-tools-for-agents.md` as "collaborator tools", with no agent wording.

- [ ] **Step 1: Write the failing test.** `index` startup with `AUTH_MODE=proxy` exits non-zero with the message above.
- [ ] **Step 2: Remove the code.** Then:
  - `grep -rn "AUTH_MODE=proxy\|PROXY_AUTH\|kind === 'agent'\|viaUserId" --exclude-dir=node_modules .` returns only plan and spec files dated before 2026-12-09;
  - `tsc` and the API suite are green.
- [ ] **Step 3: Commit.** `refactor(api)!: remove agent rows and proxy sign-in`

### Task 16: Adapt the c1 features to provenance and scopes

D2, D8, B1, B3, B4.

**Files:**
- `lib/publish.ts`: `resolveCreateVisibility` and `created_via`, for upload, MCP create and fork.
- `lib/threadCarry.ts` and `routes/threads.ts`: `resolved_via`.
- `lib/events.ts`:
  - lifecycle events inherit the request's `via`;
  - system events use `SYSTEM_PROVENANCE`;
  - the status "latest" is keyed by `(author_id, via->>'authId')`;
  - the `scope=me` owner stream is the principal's own.
- `routes/events.ts`: the stream's access key carries `grantId`.
- `mcp/tools.ts`:
  - the c1 tools (`primer_set_status`, `primer_reply_to_thread`, `primer_resolve_thread`, `primer_lookup_user`, `primer_add_collaborator`, `primer_list_collaborators`) get their `TOOL_SCOPES`;
  - `primer_add_collaborator` by email needs `users:read`;
  - comment formatting uses `actorLabel`.
- `routes/library.ts`: "mine" is `uploader_id = userId`.
- `routes/comments.ts`: carried-reply paths use `mayEditComment`.

- [ ] **Step 1: Extend the tests.**
  - `provenanceCoverage` and `capabilityEquivalence` cover the c1 routes and tools: status, lifecycle events, collaborator tools, and resolve.
  - `threads.test.ts` "resolve needs write, not a person": a key with `comments:write` resolves a thread a person wrote in → 200, with `resolved_via.kind === 'api_key'`.
- [ ] **Step 2: Run** `~/.local/bin/tmo 600 pnpm -r test`, `tsc` and `db:generate`. All green.
- [ ] **Step 3: Review and push.** Run the Codex review with `--base origin/chunk1/stateless-collab`, fix the findings, and push `id/c1`. Do not force-push.

---

## Part 3: c2 (`id/c2`)

### Task 17: Merge c1 into c2, then restack

- [ ] `git -C wt-id-c2 merge id/c1`.
- [ ] Journal: idx 15-17 from c1, idx 18-20 from c2.
- [ ] Restack snapshots 0018-0020 with the Task 14 script: apply the c1 schema delta and chain `prevId` from the new 0017.
- [ ] Verify: `db:generate` prints "No schema changes", and `src/db` passes.
- [ ] Fix compile errors in c2 code that reads `kind`, `viaUserId` or proxy settings.
- [ ] Commit the merge.

### Task 18: Live documents on provenance; drop the proxy path from y/hub

D2, D12, B2, B3, B5, B8.

**Files:**
- Modify:
  - `apps/api/src/live/service.ts:24-41`: `attributionFor(user, runId)` returns `{ source: isOwnAct(user.via) ? 'human' : 'ai', actorId: user.id, runId, via: user.via }`. `seedLiveDoc` uses it, with no `kind` check.
  - `live/hub-client.ts:86-112`: `customAttributions` adds `{ auth: via.authId ?? 'session' }` and `{ label: actorLabel(…) }`.
  - `apps/api/drizzle/0020_live_connections.sql`, edited in place, and `meta/0020_snapshot.json`: `live_connections` adds `grant_id uuid null references oauth_consents(id) on delete cascade` and `via jsonb`. Add these to `identityRepair.ts` with `ADD COLUMN IF NOT EXISTS`.
  - `live/connections.ts`: `noteLiveConnection` stores `grant_id` and `via`.
  - `auth/revocation.ts`: `liveDocumentsOf` matches `{ grantId }`.
  - `packages/yhub-auth/src/{plugin.js,server.js,README.md}`: remove `identityHeader`/`PROXY_AUTH_HEADER`, and reject a `primer-agent` header with 400.
  - `docker-compose{,.selfhost}.yml`, `docs/self-host.md:198`, `vitest.live.config.ts:9`.
  - `live/hub.live.test.ts:14,30-52,213-233`: delete the proxy socket test.
  - `live/access.ts`: unchanged. A bearer gets `read`.
- [ ] **Step 1: Write the failing tests.**
  - `live.test.ts`:
    - `primer_apply_ops` through a grant with an agent label stores `source:'ai'`, `auth:<grantId>` and `label:'Researcher (via Mock User, AidenHQ)'`;
    - through a key holding `decide`, it stores `source:'human'`.
  - `hub.live.test.ts`:
    - a bearer socket's awareness update is rejected;
    - `revokeGrant` closes that grant's socket.
  - The `capabilityEquivalence` live-ops row is enabled.
- [ ] **Step 2: Run** `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run src/live` and `~/.local/bin/tmo 600 pnpm --filter @primer/api exec vitest run --config vitest.live.config.ts`. Then confirm `db:generate` reports no changes.
- [ ] **Step 3: Changeset.** Add to `.changeset/chunk2-live-documents.md`: "live edits record which authorization made them".
- [ ] **Step 4: Review and push.** Run the Codex review with `--base origin/chunk2/live-docs`, fix the findings, commit `feat(live): attribute live edits to authorizations`, and push.

---

## Part 4: c3 (`id/c3`)

### Task 19: Merge c2 into c3, then restack

- [ ] Same procedure as Task 17, with `git merge id/c2`.
- [ ] Journal: idx 15-20 from c2, idx 21 from c3.
- [ ] Restack `0021_snapshot.json` with both the c1 delta and c2's 0020 delta. The old snapshot comes from `git show 3bca8dd:apps/api/drizzle/meta/0021_snapshot.json`.
- [ ] Verify there are no changes, then commit.

### Task 20: Records, widgets, suggestions, presence and people on provenance

D2, D8, B3.

**Files:**
- Modify:
  - `apps/api/drizzle/0021_rich_live.sql`, edited in place, and its snapshot: add `doc_records.updated_via jsonb` and `widgets.updated_via jsonb`. Add both to `identityRepair.ts`.
  - `db/schema.ts`.
  - `records/store.ts:63,87-111`: `writeInTx(…, user)` sets `updated_via`.
  - `widgets/store.ts:51,188,210,218,281`: delete `aiBy`, use `attributionFor`, and set `updated_via`.
  - `routes/records.ts:42`: use `attributionFor`.
  - `lib/publish.ts:381`.
  - `page/service.ts:177`.
  - `live/suggest.ts:18,36,67`: the fork sync uses `SYSTEM_PROVENANCE`.
  - `live/access.ts:126`: presence is noted for any bearer, keyed `auth:<authId>[:<agentId>]` and carrying `via`.
  - `live/connections.ts:57-63`: `presentOn` returns `PresentActor = { id; name: actorLabel; via: ProvenanceDTO | null }`.
  - `routes/collaborators.ts:161-188` and `routes/users.ts:50-57`: remove `kind`.
  - `packages/api-types`: drop `kind` from `PresentActor` and `DocumentPeopleResponse.people[]`.
  - `apps/web/src/live/Presence.tsx:18-19,28,59,126`: render from `via`.
  - Test fixtures that set `kind`/`viaUserId`: `blocks.test.ts:28`, `blocks.live.test.ts:26`, `suggest.live.test.ts:46,122`, `page.test.ts:50`, `widgets.test.ts:43`, `widgets.live.test.ts:28`, `collaborators.test.ts:67-80`, `users.test.ts:231`.
- [ ] **Step 1: Write the failing tests.**
  - Records written through a grant: `updated_via.kind === 'oauth_grant'` and `source:'ai'`. Through a session: `'human'`.
  - `widget_publish` through a key sets `updated_via.authId`.
  - Two agent labels on one grant show as two present actors.
  - `provenanceCoverage` is extended to records, widgets and suggestions.
- [ ] **Step 2: Run** `~/.local/bin/tmo 600 pnpm -r test`, the live config, and `db:generate` (no changes).
- [ ] **Step 3: Changeset.** In `.changeset/chunk3-rich-live.md`, change "people and agents by name" to "the person and the authorization".
- [ ] **Step 4: Review and push.** Run the Codex review with `--base origin/chunk3/rich-live`, fix the findings, commit `feat(live): records, widgets and presence carry provenance`, and push.

---

## Open questions (resolved here; owner to confirm)

1. **The repair runs from `migrate.ts`, not as a drizzle migration.** A drizzle migration placed anywhere in the stack is skipped on databases whose last-applied `when` is higher. The repair is guarded and runs on every start. It goes away once no dev, staging or fork database has run the old chain. The alternative is to reset those databases.
2. **0020 and 0021 are edited in place**, with their columns also added in the repair. Appending new migrations would force `when` bumps down the stack.
3. **The SQL table name stays `oauth_consents`, with one live grant per user and client.** Approving a wider ceiling replaces the grant. This avoids an interactive drizzle prompt and survives the rolling deploy.
4. **Declared capability differences at cutover.**
   - Authorizations create private unless they ask (D7).
   - Unscoped PATs lose folders and token listing (B1).
   - Without `decide`, no authorization edits the principal's session-written comments (B4).
   - OAuth tokens lose delete and external share (D15).
   - Keys holding `documents:write` may now widen a private document to org (D15).
5. **The claude.ai connector's documents start private** until the model passes `visibility: org`, which the plugin skill text now explains. This is user-visible and the owner has accepted it (D7).
6. **The new CLI requests `read write share`**, so it loses delete and external share, which old device PATs had. The person can tick more on the consent page only if the CLI requests every bundle. The recommendation is the narrower default.
7. **Default expiry.** 90 days applies to new personal keys only. Service tokens and provisioned keys get no expiry unless one is given.
8. **`AUTH_MODE=okta` and the `OKTA_*` env names stay** (D12's "generalise" is the type names and docs). Renaming the env would force a coordinated change to Polygon's deploy config.
9. **Merge cost.** Base deliberately ports c1's `auth/revocation.ts` and keeps the `oauth_consents` name to shrink the c1 merge. The c1 merge (Task 14) still conflicts in about 20 files, all listed there.
10. **Migration number.** D1 says the identity migration "reuses number 0017", but D19 and the PR shape put it at the bottom of the stack as 0015. The plan uses 0015, and the spec's D1 line should be updated.
11. **Rolling deploy.** The read-path `normalizeStoredScopes` covers rows that old replicas write after the migration. A later release can run a second sweep and delete the mapping.
