---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Add `FolderNameRequest` and `SetDocumentFolderRequest`, Zod schemas for the bodies of the folder create, rename and file-in-folder requests, with their types inferred from the schemas. The API now validates those bodies with them; a refused request gets the same status and body as before.
