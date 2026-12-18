---
"@primer/api": minor
---

A sign-in can flag a principal as a service account from a claim in the identity provider's ID token. `SERVICE_ACCOUNT_CLAIM` names the claim and `SERVICE_ACCOUNT_CLAIM_VALUE` the value that marks one: set both or neither, because one without the other (or either empty) stops the API from starting. The match is exact: a string equal to the value, or a list that holds it. The claim only sets the flag; signing in without it never clears it, and with neither setting nobody is flagged at sign-in. `OKTA_EXTRA_SCOPES` adds scopes, separated by spaces, to the `openid profile email` requested at sign-in, for providers that send the claim only when a scope such as `groups` is requested. A flagged principal can't create a key or approve access with full access.
