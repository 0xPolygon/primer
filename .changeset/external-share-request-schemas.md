---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Add `RequestExternalCodeRequest`, `VerifyExternalCodeRequest`, `AddExternalRecipientRequest` and `PublishExternalShareRequest`, Zod schemas for the bodies of the external share requests, with their types inferred from the schemas. `AddExternalRecipientRequest` and `PublishExternalShareRequest` keep their names and shapes. The API now validates those bodies with them, and a refused request gets the same status and body as before, with one exception: publishing an external share with a body that is not JSON or has no string `versionId` now answers `400` with `{"error":"invalid_version"}` instead of a server error.
