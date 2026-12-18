---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Validate the bodies of API key creation, service account creation, service account key creation and authorization edits with Zod schemas, and the credential kind in the authorization routes. Valid requests and refused requests get the same responses as before. `CreateTokenRequest`, `CreateServiceAccountRequest` and `UpdateAuthorizationRequest` are now Zod schemas with their types inferred, and the new `AuthorizationKind` schema names the two kinds of credential.
