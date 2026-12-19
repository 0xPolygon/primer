---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Add `OAuthClientRegistrationRequest`, `OAuthTokenGrantType`, `OAuthAuthorizationCodeTokenRequest` and `OAuthRefreshTokenRequest`, Zod schemas for the bodies of OAuth client registration and token requests, with their types inferred from the schemas. The API now validates those bodies with them; a refused request gets the same status and OAuth error body as before.
