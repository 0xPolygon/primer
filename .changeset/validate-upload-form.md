---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Add `UploadForm`, a Zod schema for the fields of the `POST /api/upload` multipart form, with its type inferred from the schema. The upload route now reads its form through it. Uploads get the same responses as before, refusals included.
