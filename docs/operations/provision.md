# Provisioning principals and keys

`provision` is for installs that start with nobody at a browser: it ensures a principal (an identity-provider account, or a named service account) and one scoped API key for it, from a JSON file. Running it again changes nothing. It also lists a principal's keys and revokes a key.

## Who runs it

An operator of the deployment, or the bundle's start-up script. It talks to the database directly, so the caller needs the deployment's `DATABASE_URL` (and `OKTA_ISSUER`, for person principals) and nothing else: it needs no Primer account and no session. Treat that access like database access, because it is.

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

- **Person principal.** `issuer` must equal `OKTA_ISSUER`, and the principal id is `subject`, the id `/auth/callback` signs the person in as.
- **Service principal.** `{ "service": "<id>", "email": …, "name": … }`. The id is used as given.
- **Existing principals.** A principal is created if it does not exist, and the row records that `provision` created it and in which form (person or service). `provision` names only principals it created: a repeat must use the same form, email and name, and fails otherwise (it never overwrites an email or a name). Any other existing id is refused, even when the email and name match: a person who has signed in, a principal from before `provision`, or the seeded `service-claude` account.
- **Key.** The caller mints the secret (`primer_pat_…`) and sends only its sha256 and the first 8 characters of its random part (`prefix`), so the secret never reaches Primer. The key is matched by hash: a matching key gets its label, scopes and expiry set to the spec, and a revoked key makes the call fail. `scopes` is a list of bundles (`read`, `write`, `share`, `share_external`, `delete`) or `"full"` (all of them). A service principal cannot hold all of them, however they are named: list fewer. `expiresAt` is an ISO time, or absent for no expiry.

## Bundled install

The bundle provisions its own principal and key at start-up with `ensure`, using the id its identity provider emits as `sub`, and a `read write share` key. Provisioning is safe to repeat, so run it on every start. An install upgraded from before `provision` already has its principal and key: `ensure` refuses that principal, because `provision` did not create it. Such an install keeps its existing key and does not run `ensure`. It must run against the same image version as the server, so the entry point and the schema agree.

**Upgrade gate.** Upgrade the bundled install only when both hold:

1. its identity provider emits the existing principal ids as `sub`, so nobody gets a second account (the existing principal signs in as itself and keeps what it owns);
2. its subscriber reads `via` on events and comments (it still works without, but attribution is lost).

Old keys keep working across the upgrade with the scopes they had.

## Migrating a service account

An agent that acts as a seeded service row (for example `service-claude`) moves to its own identity-provider account. Old service tokens keep working until the switch, so the assistant never stops working.

1. Create an identity-provider account for the assistant.
2. The assistant signs in as that account and creates its own scoped key in a session (Settings), with fewer than all the scopes.
3. Move what the old service row owns (documents, collaborator roles) to the new principal.
4. The assistant switches to the new key. It must send `visibility: org` on upload wherever it means to publish to the organization, because documents created through a key are private by default.
5. Verify that an upload with the new key is visible to the organization.
6. Retire the old service tokens (admin section of the tokens settings page, or `list` and `revoke` here), then remove the old service row and the admin service-token routes in a follow-up change.

Until step 6 the admin service-token routes stay.
