---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Add `AuthStateCookie` and `OidcIdentityClaims`, Zod schemas for the sign-in state cookie and the identity claims read from a verified ID token, with their types inferred from the schemas. Sign-in now parses both with them; a malformed state cookie and an ID token missing its subject, email or name are refused with the same status and body as before.
