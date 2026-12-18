# Service accounts from the sign-in claim

A principal can be flagged as a service account (`users.is_service_account`) at sign-in, from a claim in the ID token from the token endpoint (issuer, audience, expiry, nonce and signature checked) that the identity provider sends. The flag keeps the principal out of people search and notification email, and it is how the rule that no single key or grant of a service account holds full access finds it. This page configures which claim and value mean "service account". Without it, nobody is flagged at sign-in; `provision` with `"serviceAccount": true` and the admin "Service accounts" section flag principals by other routes, see [provisioning](provision.md).

## Configuration

| Variable | Example | Meaning |
| --- | --- | --- |
| `SERVICE_ACCOUNT_CLAIM` | `groups` | The name of the ID token claim to read. |
| `SERVICE_ACCOUNT_CLAIM_VALUE` | `primer-service-accounts` | The value that means "service account". |
| `OKTA_EXTRA_SCOPES` | `groups` | Extra OAuth scopes, separated by spaces, requested at sign-in in addition to `openid profile email`. |

- **Both or neither.** Set `SERVICE_ACCOUNT_CLAIM` and `SERVICE_ACCOUNT_CLAIM_VALUE` together, or neither. Setting only one, or setting either to an empty or blank (whitespace-only) string, stops the API from starting. With neither set, nobody is flagged at sign-in.
- **`OKTA_EXTRA_SCOPES` is optional and only adds.** `openid profile email` is always requested. Each extra must be a valid OAuth scope token (RFC 6749 section 3.3: printable ASCII without space, `"` or `\`); an invalid one stops the API from starting. Use it when the identity provider only puts the claim in the ID token for a scope.
- The three settings are checked at start-up in every `AUTH_MODE`, so a mistake fails on a development machine too, but they only take effect with `AUTH_MODE=okta`.

## What matches

The claim is read from the ID token from the token endpoint (issuer, audience, expiry, nonce and signature checked) only: not from the access token, the token response or the userinfo endpoint. The match is exact and case-sensitive:

- a string claim marks the principal when it equals the value;
- a list claim marks the principal when one of its items equals the value.

Anything else does not mark it: a different case, surrounding spaces, part of a string, a comma-separated list in one string, a number, a missing claim.

## What it does at sign-in

The sign-in callback sets `users.is_service_account` when the claim matches, for a new account or an existing one. It only ever sets the flag: a later sign-in without the claim, or after the settings are removed, leaves the flag set. Clearing it is not done by sign-in. The first sign-in that changes the flag from unset to set is logged with the user id.

Flagging a principal does not change keys it already holds. A key or OAuth grant of that principal with full access keeps it until it is fixed by hand; see [After the migration: service-account keys with full access](provision.md#after-the-migration-service-account-keys-with-full-access), whose query can be run at any time. From the sign-in that flags it, the principal cannot create a key or approve a consent with full access, and Settings offers it no full access.

## If the flag is wrong

A principal flagged by mistake, for example by a wrong group membership or a mis-set `SERVICE_ACCOUNT_CLAIM_VALUE`, pays for it in four ways: it is left out of people search and notification email, no single key or grant of it holds full access, the keys it makes for itself have no expiry by default, where a person's keys get 90 days, and the admin service-account routes list it and revoke its keys (they mint no key for a principal that can sign in). Sign-in never clears the flag, by design. The fix is by hand, and only someone with access to the database can make it: `UPDATE users SET is_service_account = false WHERE id = '<id>';`. Fix the group or the setting first, because a later sign-in whose claim still matches sets the flag again.

## What the identity provider must send

The claim must be in the ID token. Primer does not ask the identity provider for it any other way. A subject that starts with `service-` is reserved: sign-in refuses it (403 `subject_not_allowed`) and `provision` refuses it, because that prefix belongs to the accounts an admin creates, so no identity provider may issue one.

- **Okta.** Configure the Primer application so its ID token carries a groups claim, and set `SERVICE_ACCOUNT_CLAIM` to that claim's name (for example `groups`) and `SERVICE_ACCOUNT_CLAIM_VALUE` to the name of the group for service accounts. Depending on how the application is set up, Okta may only include the claim when the `groups` scope is requested: then set `OKTA_EXTRA_SCOPES=groups`.
- **A deployment with another issuer.** Set `SERVICE_ACCOUNT_CLAIM` to the claim that issuer emits and `SERVICE_ACCOUNT_CLAIM_VALUE` to the group name it emits for service accounts.
- **Any other provider.** Whatever claim name and value it puts in the ID token; both are configuration.

To check a setting, sign in as a test principal that should match and look for the log line `sign-in flagged the user as a service account`; an account that is already flagged does not log it.
