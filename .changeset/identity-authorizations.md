---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-api-types": minor
---

Everything acting for a person is now a named, scoped, revocable authorization: an OAuth grant or an API key. Settings lists both in one place, where each can be renamed or revoked, with its scopes shown as bundles (`read`, `write`, `share`, `share_external`, `delete`), last use and expiry; a connected app can also be narrowed there. New keys require scopes, offer a Full access switch and expire after 90 days unless another expiry is chosen. Writes record the authorization that made them in `via`, while the author shown stays the person; changes no returned row records are written as events in the `primer` namespace, which event reads return only when asked for with `?namespace=primer`; documents created through one are private unless `visibility: "org"` is sent, and `pnpm --filter @primer/api provision` creates principals and scoped keys from a file. Every client signs in with the OAuth authorization code flow and PKCE: callbacks stay on the existing allow-list (the claude.ai connector, plus loopback on any port), the consent page marks every client but the claude.ai connector as unverified, shows where the access goes and warns when it returns to this computer, and the old `/api/device` login and its `/device` page are removed (keys it issued keep working).
