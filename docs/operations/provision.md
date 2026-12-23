# Provisioning principals and keys

`provision` is for installs that start with nobody at a browser: it ensures a principal, named by its identity-provider issuer and subject (and flagged as a service account when the spec says so), and one scoped API key for it, from a JSON file. Running it again changes nothing, but the repeat fails once the principal has signed in with a different email or name from the identity provider, because sign-in overwrites both and `provision` never changes them. It also lists a principal's keys and revokes a key.

## Who runs it

An operator of the deployment, or the bundle's start-up script. It talks to the database directly, so the caller needs the deployment's `DATABASE_URL` (and `OKTA_ISSUER`) and nothing else: it needs no Primer account and no session. Treat that access like database access, because it is.

The same entry point is built into the released image, like the purge job, so one command works everywhere:

```sh
# in the released image or a container started from it
node dist/jobs/provision-cli.js ensure --spec spec.json
node dist/jobs/provision-cli.js list --principal <principal id>
node dist/jobs/provision-cli.js revoke --key <key id>

# from a checkout
pnpm --filter @primer/api provision ensure --spec spec.json
```

Each command prints one line of JSON and exits non-zero with `{"error":"…"}` on failure.

- `ensure` prints `{"principalId":"…","keyId":"…","changed":true}`.
- `list` prints the principal's keys with `id`, `label`, `prefix`, `scopes`, `expiresAt` and `revokedAt`.
- `revoke` prints `{"keyId":"…","changed":true}`; revoking a revoked key reports `changed: false`.

## Spec

```json
{
  "principal": { "issuer": "https://idp.example.com", "subject": "okta-sub-1", "email": "alice@example.com", "name": "Alice" },
  "key": { "sha256": "<64 hex>", "prefix": "ab12cd34", "label": "Agent platform", "scopes": ["read", "write", "share"], "expiresAt": null }
}
```

- **Principal.** Every principal is named by `issuer` and `subject`, with an `email` and a `name`. `issuer` must equal `OKTA_ISSUER` (a trailing `/` does not matter), and the principal id is `subject`, the id `/auth/callback` signs the person in as. There is no other way to name a principal: a spec with a `service` field and no issuer is refused. A subject that starts with `service-` is reserved: sign-in refuses it (403 `subject_not_allowed`) and `provision` refuses it, because that prefix belongs to the accounts an admin creates, so no identity provider may issue one.
- **Service account.** Add `"serviceAccount": true` to the principal. The row is then flagged `users.is_service_account`, and no single key or grant of a service account holds full access (see **Key**; if a flag turns out wrong, see [if the flag is wrong](service-account-claim.md#if-the-flag-is-wrong)). Leave it out for a person; any value other than `true` or `false` is refused, so a typo cannot read as `true`. `serviceAccount` is only read when `provision` creates the row: it never flags or unflags a row that exists.
- **Existing principals.** A principal is created if it does not exist, and the row records that `provision` created it and whether as a service account. `provision` names only principals it created: a repeat must name it the same way (with or without `"serviceAccount": true`) and give the same email and name, and fails otherwise (it never overwrites an email or a name). Any other existing id is refused, even when the email and name match: a person who has signed in, a principal from before `provision`, or the seeded `service-claude` account.
- **Key.** The caller mints the secret (`primer_pat_…`) and sends only its sha256 and the first 8 characters of its random part (`prefix`), so the secret never reaches Primer. The key is matched by hash: a matching key gets its label, scopes and expiry set to the spec, and a revoked key makes the call fail. `scopes` is a list of bundles (`read`, `write`, `share`, `share_external`, `delete`) or `"full"` (all of them). A service account cannot hold all of them: `"full"`, or all five bundles listed, is refused and nothing is created. The refusal reads the row, so it also applies to a principal that `provision` created as a person and that was flagged as a service account afterwards (for example by the sign-in claim, see [Service accounts from the sign-in claim](service-account-claim.md)); list fewer. `expiresAt` is an ISO time, or absent for no expiry.

## Bundled install

The bundle provisions its own principal and key at start-up with `ensure`, using the id its identity provider emits as `sub`, and a `read write share` key. Provisioning is safe to repeat, so run it on every start. An install upgraded from before `provision` already has its principal and key: `ensure` refuses that principal, because `provision` did not create it. Such an install keeps its existing key and does not run `ensure`. It must run against the same image version as the server, so the entry point and the schema agree.

**Upgrade gate.** Upgrade the bundled install only when both hold:

1. its identity provider emits the existing principal ids as `sub`, so nobody gets a second account (the existing principal signs in as itself and keeps what it owns);
2. its subscriber reads `via` on events and comments (it still works without, but attribution is lost).

Old keys keep working across the upgrade with the scopes they had.

## Migrating a service account

An agent that acts as a service account that has not moved yet (the seeded `service-claude`, or an account an admin created under "Service accounts" in Settings: a row flagged `users.is_service_account` that cannot sign in) moves to its own identity-provider account, one account at a time. Its admin-minted tokens keep working until the switch, so the tool never stops working.

1. Create an identity-provider account for the tool. Make sure it is flagged as a service account, so the no-full-access rule applies to it: either set up the sign-in claim so its sign-in flags it ([Service accounts from the sign-in claim](service-account-claim.md)), or create it with `provision` and `"serviceAccount": true`.
2. The tool signs in as that account and creates its own scoped key in a session (Settings). No single key of a service account holds full access, so the key leaves at least one permission out.
3. Move what the old service row owns (documents, collaborator roles) to the new principal. Primer has no operation that changes a document's owner, so this step cannot be done through Primer yet.
4. The tool switches to the new key. It must send `visibility: org` on upload wherever it means to publish to the organization, because documents created through a key are private by default.
5. Verify that an upload with the new key is visible to the organization.
6. Retire the old service tokens (the "Service accounts" section of the tokens settings page, which uses the admin routes under `/api/service-accounts`, or `list` and `revoke` here), then remove the old service row. The admin service-account routes stay until the last flagged row that cannot sign in is removed; they refuse full access in every form.

## After the migration: service-account keys with full access

The cutover migration gives every API key that had no scopes and no expiry every scope (`packages/db/drizzle/0016_identity_authorizations.sql`; an unscoped key with an expiry is an old device-login key and gets the default bundle), and that includes a key of a flagged service account: it keeps working, with full access, and is not narrowed for you. A key minted before a principal was flagged is not changed by flagging either. No single key or grant of a service account may hold full access, so after the migration has run in an environment, list these keys and fix each by hand. Run the query again whenever you want to check: it only reads.

It lists every active API key (not revoked, not expired) and every OAuth grant of a principal flagged `users.is_service_account` that holds full access (the grant rows matter because a refresh under a grant approved before the principal was flagged is not a mint path the rule covers, and this query finds that grant). Full access is every scope in `FULL_ACCESS` (`packages/api-types/src/scopes.ts`, built from `API_TOKEN_SCOPES`); the eleven scopes written out below must match that list, so compare them when the list changes.

```sql
SELECT 'api_key' AS kind, t.id::text AS id, u.id AS principal_id, u.email, t.name AS label,
       t.token_prefix AS prefix, t.expires_at, t.last_used_at
FROM api_tokens t
JOIN users u ON u.id = t.user_id
WHERE u.is_service_account
  AND t.revoked_at IS NULL
  AND (t.expires_at IS NULL OR t.expires_at > now())
  AND t.scopes @> ARRAY[
  'documents:read',
  'documents:write',
  'comments:write',
  'events:write',
  'collaborators:manage',
  'users:read',
  'documents:publish',
  'documents:create_org',
  'documents:share_external',
  'documents:delete',
  'folders:write'
  ]
UNION ALL
SELECT 'oauth_grant', g.id::text, u.id, u.email, COALESCE(NULLIF(g.label, ''), g.client_id),
       NULL, NULL, g.last_used_at
FROM oauth_consents g
JOIN users u ON u.id = g.user_id
WHERE u.is_service_account
  AND g.scopes ?& ARRAY[
  'documents:read',
  'documents:write',
  'comments:write',
  'events:write',
  'collaborators:manage',
  'users:read',
  'documents:publish',
  'documents:create_org',
  'documents:share_external',
  'documents:delete',
  'folders:write'
  ]
ORDER BY 1, 3, 5;
```

Fix each row it returns:

- **`api_key`.** Mint a replacement with fewer scopes and move the tool to it, then revoke the old key. For an account an admin created (its id starts with `service-`), both go through the admin routes (`POST /api/service-accounts/:accountId/tokens` takes fine scopes and refuses full access in every form, and `DELETE /api/service-accounts/:accountId/tokens/:tokenId` revokes), which the "Service accounts" section of the tokens settings page calls. For a principal that signs in, or that `provision` named, the admin mint route answers 404: the principal creates the replacement itself in a session (Settings), or `provision` with narrower scopes narrows a key it made; the admin revoke route still revokes the old key. To only revoke, use `list --principal <principal_id>` and `revoke --key <id>` here. The `id` column is the key id.
- **`oauth_grant`.** An OAuth grant is revoked by the principal it belongs to, in a session, in Settings (`DELETE /api/authorizations/oauth_grant/:id`); the admin routes and `provision` manage keys only. Narrowing it there is also possible.

