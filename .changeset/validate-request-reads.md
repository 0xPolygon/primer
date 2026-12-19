---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Parse the user lookup's `email` query, the sign-in `return_to` and callback queries, the `Authorization: Bearer` header and the `Primer-Agent` header with Zod schemas. Accepted and refused requests get the same responses as before. The new `UserLookupEmail`, `ReturnTo`, `AuthCallbackQuery`, `BearerAuthorization` and `PrimerAgentHeader` schemas describe those values.
