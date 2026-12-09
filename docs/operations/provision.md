# Provisioning principals and keys

`provision` creates a principal (a person or a service account) and optionally one scoped API key for it, from a JSON file. Running it again changes nothing.

```sh
pnpm --filter @primer/api provision --spec spec.json
```

It prints `{"principalId":"…","keyId":"…","changed":true}` and exits non-zero with `{"error":"…"}` on failure. It needs `DATABASE_URL`, and `OKTA_ISSUER` for person principals.

## Spec

```json
{
  "principal": { "issuer": "https://idp.example.com", "subject": "okta-sub-1", "email": "aiden@example.com", "name": "Aiden" },
  "key": { "sha256": "<64 hex>", "prefix": "ab12cd34", "label": "AidenHQ", "scopes": ["read", "write", "share"], "expiresAt": null }
}
```

- **Person principal.** `issuer` must equal `OKTA_ISSUER`, and the principal id is `subject`. That is the id `/auth/callback` signs the person in as, so an existing principal keeps its documents and roles. Use the id the person already has, for example `proxy:u_abc`.
- **Service principal.** `{ "service": "service-claude", "email": …, "name": … }`. The id is used as given.
- **Key.** The caller mints the secret (`primer_pat_…`) and sends only its sha256 and the first 8 characters of its random part (`prefix`), so the secret never reaches Primer. The key is matched by hash: a matching key gets its label, scopes and expiry set to the spec, and a revoked key makes the call fail. `scopes` is a list of bundles (`read`, `write`, `share`, `share_external`, `delete`, `decide`) or `"full"` (every scope, including `decide`). `expiresAt` is an ISO time, or absent for no expiry.

## AidenHQ bundle

The bundle provisions its own principal and key at start-up with the call above, using the id its OIDC issuer emits as `sub`, and a `read write share` key. Provisioning is safe to repeat, so run it on every start.

**Upgrade gate.** Upgrade the bundled AidenHQ only when both hold:

1. its OIDC issuer emits the existing principal ids as `sub`, so nobody gets a second account;
2. its subscriber reads `via` on events and comments (it still works without, but attribution is lost).

Old keys keep working across the upgrade with the scopes they had.

## Claude Tag runbook (dated 2026-12-09)

Claude Tag acts as the existing `service-claude` principal, which stays in place and needs no ownership move.

1. Provision a `read write share` key:
   ```json
   { "principal": { "service": "service-claude", "email": "<existing email>", "name": "Claude" },
     "key": { "sha256": "…", "prefix": "…", "label": "Claude Tag", "scopes": ["read", "write", "share"] } }
   ```
   Use the principal's existing email and name; a different value updates them.
2. Switch Claude Tag to the new key. It must send `visibility: org` on upload wherever it means to publish to the organization, because documents are private by default.
3. Verify that a Claude Tag upload is visible to the organization.
4. Revoke the old service tokens through `/api/service-tokens` (admin section of `/settings/tokens`).
5. Remove the service-token routes in a follow-up PR.

## padd

padd sends `visibility: org` on upload where it means it, before the cutover. Master's upload ignores unknown form fields, so it can send the field today.
